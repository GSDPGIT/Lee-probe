//! Linux-only metric collection, read directly from /proc, /sys, and statvfs.
//! sysinfo is not used: it misreports memory and disk for this purpose.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;

/// Interfaces that carry neither this machine's traffic nor its identity:
/// loopback, container and VM networks, and tunnels/proxies whose bytes reach
/// the wire a second time inside their carrier.
const SKIP_IFACES: &[&str] = &[
    "lo",
    "docker",
    "veth",
    "br-",
    "virbr",
    "tap",
    "tun",
    "utun",
    "mihomo",
    "clash",
    "wg",
    "tailscale",
    "cni",
    "flannel",
    "podman",
    "fwbr",
    "fwpr",
    "fwln",
    "ifb",
    "gretap",
    "erspan",
    "kube",
    "cali",
    "nerdctl",
    "lxc",
    "cilium",
    "zt",
];

/// Pseudo/virtual filesystems that must not count toward disk totals.
const SKIP_FSTYPES: &[&str] = &[
    "tmpfs",
    "devtmpfs",
    "proc",
    "sysfs",
    "cgroup",
    "cgroup2",
    "devpts",
    "mqueue",
    "hugetlbfs",
    "debugfs",
    "tracefs",
    "securityfs",
    "pstore",
    "bpf",
    "configfs",
    "fusectl",
    "binfmt_misc",
    "autofs",
    "squashfs",
    "ramfs",
    "efivarfs",
    "nsfs",
    "overlay",
    "ecryptfs",
    "fuse",
    "rpc_pipefs",
    "nfs",
    "nfs4",
    "cifs",
    "smb3",
    "ceph",
    "glusterfs",
    "9p",
];

/// Block device prefixes excluded from physical disk I/O rate totals.
const SKIP_BLOCK_PREFIXES: &[&str] = &["loop", "ram", "zram", "dm-", "md", "sr", "fd", "nbd"];

/// Minimum filesystem size to appear in per-mount `disks` breakdown (64 MiB).
const MIN_DISK_MOUNT_BYTES: u64 = 64 * 1024 * 1024;

/// Maximum number of per-mount entries carried in a report.
const MAX_DISK_MOUNTS: usize = 16;

/// Reusable read buffer capacity for `/proc` text files.
const READ_BUF_CAP: usize = 8192;

#[derive(Serialize, PartialEq, Eq, Clone, Debug)]
pub struct Facts {
    pub hostname: String,
    pub os: String,
    pub kernel: String,
    pub arch: String,
    pub virt: String,
    pub cpu_name: String,
    pub cpu_cores: u32,
    pub agent_version: String,
    /// The host's own addresses, public ones first; see [`pick`].
    pub ipv4: String,
    pub ipv6: String,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct DiskMount {
    pub mount: String,
    pub fs: String,
    pub total: u64,
    pub used: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct Metrics {
    pub boot_id: String,
    pub iface: String,
    pub uptime: u64,
    #[serde(serialize_with = "hundredths")]
    pub cpu: f32,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "opt_hundredths")]
    pub cpu_steal: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "opt_hundredths")]
    pub cpu_iowait: Option<f32>,
    #[serde(serialize_with = "hundredths_each")]
    pub load: [f32; 3],
    pub mem_total: u64,
    pub mem_used: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mem_cached: Option<u64>,
    pub swap_total: u64,
    pub swap_used: u64,
    pub disk_total: u64,
    pub disk_used: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_read: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_write: Option<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub disks: Vec<DiskMount>,
    pub net_rx_total: u64,
    pub net_tx_total: u64,
    pub net_rx: u64,
    pub net_tx: u64,
    pub tcp: u32,
    pub udp: u32,
    pub procs: u32,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "opt_hundredths")]
    pub temp: Option<f32>,
}

fn hundredths<S: serde::Serializer>(value: &f32, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_f64(round2(*value))
}

fn opt_hundredths<S: serde::Serializer>(value: &Option<f32>, s: S) -> Result<S::Ok, S::Error> {
    match value {
        Some(v) => s.serialize_f64(round2(*v)),
        None => s.serialize_none(),
    }
}

fn hundredths_each<S: serde::Serializer>(values: &[f32; 3], s: S) -> Result<S::Ok, S::Error> {
    values.map(round2).serialize(s)
}

pub fn round2(value: f32) -> f64 {
    (f64::from(value) * 100.0).round() / 100.0
}

/// The traffic filter set by `--iface`: full interface names separated by
/// commas.
#[derive(Default)]
pub struct Ifaces {
    spec: String,
    only: Vec<String>,
    skip: Vec<String>,
}

impl Ifaces {
    pub fn parse(spec: &str) -> Result<Self, String> {
        let entries: Vec<&str> = spec.split(',').map(str::trim).filter(|e| !e.is_empty()).collect();
        let mut ifaces = Self { spec: entries.join(","), ..Self::default() };
        for entry in entries {
            let (list, name) = match entry.strip_prefix('-') {
                Some(name) => (&mut ifaces.skip, name),
                None => (&mut ifaces.only, entry),
            };
            if name.is_empty() || name.starts_with('-') || name.contains(char::is_whitespace) {
                return Err(format!(
                    "--iface: {entry:?} is not an interface name; give full names separated by commas"
                ));
            }
            list.push(name.to_owned());
        }
        Ok(ifaces)
    }

    fn counts(&self, sys: &Path, name: &str) -> bool {
        if self.skip.iter().any(|n| n == name) {
            return false;
        }
        if !self.only.is_empty() {
            return self.only.iter().any(|n| n == name);
        }
        !skip_iface(name) && !is_stacked(name) && !counted_elsewhere(sys, name)
    }

    fn counts_cached(&self, sys: &Path, name: &str, cache: &mut HashMap<String, (u32, bool)>) -> bool {
        if self.skip.iter().any(|n| n == name) {
            return false;
        }
        if !self.only.is_empty() {
            return self.only.iter().any(|n| n == name);
        }
        if skip_iface(name) || is_stacked(name) {
            return false;
        }
        !counted_elsewhere_cached(sys, name, cache)
    }
}

/// Computes `boot_id/<fnv1a64>` without allocating an intermediate joined String.
fn epoch<'a>(boot_id: &str, names: impl Iterator<Item = &'a str>) -> String {
    let mut names: Vec<&str> = names.collect();
    names.sort_unstable();
    let mut digest = 0xcbf2_9ce4_8422_2325u64;
    for (i, name) in names.iter().enumerate() {
        if i > 0 {
            digest = (digest ^ u64::from(b'\n')).wrapping_mul(0x0100_0000_01b3);
        }
        for b in name.bytes() {
            digest = (digest ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
        }
    }
    format!("{boot_id}/{digest:016x}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CpuSample {
    total: u64,
    idle: u64,
    iowait: u64,
    steal: Option<u64>,
}

pub struct Collector {
    ifaces: Ifaces,
    raw_boot_id: String,
    os: String,
    kernel: String,
    virt: String,
    in_container: bool,
    cpu_name: String,
    cpu_cores: u32,
    temp_tier1: Vec<PathBuf>,
    temp_tier2: Vec<PathBuf>,
    buf: String,
    prev_cpu: Option<CpuSample>,
    prev_net_at: Option<Instant>,
    net_gen: u64,
    prev_net: HashMap<String, (u64, u64, u64)>,
    iface_cache: HashMap<String, (u32, bool)>,
    prev_disk_at: Option<Instant>,
    disk_gen: u64,
    prev_disk: HashMap<String, (u64, u64, u64)>,
    block_cache: HashMap<String, bool>,
}

impl Default for Collector {
    fn default() -> Self {
        Self::new(Ifaces::default())
    }
}

impl Collector {
    pub fn new(ifaces: Ifaces) -> Self {
        let mut buf = String::with_capacity(READ_BUF_CAP);
        let raw_boot_id = read_trim("/proc/sys/kernel/random/boot_id").unwrap_or_default();
        let os = os_pretty_name();
        let kernel = read_trim("/proc/sys/kernel/osrelease").unwrap_or_else(|| "unknown".into());
        let mounts = if read_into("/proc/self/mounts", &mut buf) { buf.as_str() } else { "" };
        let cont = container(Path::new("/"), mounts);
        let in_container = cont.is_some();
        let virt = cont.or_else(|| hypervisor().map(Into::into)).unwrap_or_else(|| "none".into());
        let (cpu_name, mut cpu_cores) = cpuinfo(&mut buf);
        if let Some(cg_dir) = in_container.then(container_cgroup_dir).flatten() {
            if read_into(cg_dir.join("cpu.max"), &mut buf) {
                cpu_cores = parse_cgroup_cpu_max(&buf, cpu_cores);
            }
        }
        let (temp_tier1, temp_tier2) =
            discover_temp_sensors(Path::new(SYS_THERMAL), Path::new(SYS_HWMON));
        buf.clear();

        Self {
            ifaces,
            raw_boot_id,
            os,
            kernel,
            virt,
            in_container,
            cpu_name,
            cpu_cores,
            temp_tier1,
            temp_tier2,
            buf,
            prev_cpu: None,
            prev_net_at: None,
            net_gen: 0,
            prev_net: HashMap::new(),
            iface_cache: HashMap::new(),
            prev_disk_at: None,
            disk_gen: 0,
            prev_disk: HashMap::new(),
            block_cache: HashMap::new(),
        }
    }

    /// The interfaces the traffic totals include at this moment.
    pub fn counted_ifaces(&self) -> Vec<String> {
        let dev = fs::read_to_string("/proc/net/dev").unwrap_or_default();
        net_dev(&dev)
            .filter(|(name, ..)| self.ifaces.counts(Path::new(SYS_NET), name))
            .map(|(name, ..)| name.to_owned())
            .collect()
    }

    /// Memory, swap and disk totals as a report carries them, for the first
    /// hello of a session alone.
    pub fn capacities(&self) -> [(&'static str, u64); 3] {
        let mem_text = fs::read_to_string("/proc/meminfo").unwrap_or_default();
        let mem = parse_meminfo(&mem_text);
        let zfs_arc = if self.in_container {
            0
        } else {
            fs::read_to_string("/proc/spl/kstat/zfs/arcstats").map_or(0, |s| parse_zfs_arc(&s))
        };
        let (mut mem_total, _, _) = mem_stats(&mem, zfs_arc);
        if let Some(cg_dir) = self.in_container.then(container_cgroup_dir).flatten() {
            let cg_max = fs::read_to_string(cg_dir.join("memory.max")).unwrap_or_default();
            let cg_cur = fs::read_to_string(cg_dir.join("memory.current")).unwrap_or_default();
            let cg_stat = fs::read_to_string(cg_dir.join("memory.stat")).unwrap_or_default();
            mem_total = apply_cgroup_mem((mem_total, 0, 0), &cg_max, &cg_cur, &cg_stat).0;
        }
        let swap_total = swap_used(&mem).0;
        let mounts_text = fs::read_to_string("/proc/self/mounts").unwrap_or_default();
        let (disk_total, _, _) = scan_disks(&mounts_text, Path::new(SYS_BTRFS));
        [("mem_total", mem_total), ("swap_total", swap_total), ("disk_total", disk_total)]
    }

    /// Static hardware properties are cached at startup; only dynamic `hostname`
    /// and interface `addresses()` are re-read on each periodic check.
    pub fn facts(&self) -> Facts {
        let (ipv4, ipv6) = addresses();
        Facts {
            hostname: read_trim("/proc/sys/kernel/hostname").unwrap_or_else(|| "unknown".into()),
            os: self.os.clone(),
            kernel: self.kernel.clone(),
            arch: std::env::consts::ARCH.into(),
            virt: self.virt.clone(),
            cpu_name: self.cpu_name.clone(),
            cpu_cores: self.cpu_cores,
            agent_version: env!("CARGO_PKG_VERSION").into(),
            ipv4,
            ipv6,
        }
    }

    pub fn collect(&mut self) -> Metrics {
        let now = Instant::now();

        let mem = if read_into("/proc/meminfo", &mut self.buf) {
            parse_meminfo(&self.buf)
        } else {
            MemInfo::default()
        };
        let zfs_arc = if !self.in_container && read_into("/proc/spl/kstat/zfs/arcstats", &mut self.buf) {
            parse_zfs_arc(&self.buf)
        } else {
            0
        };
        let (mut mem_total, mut mem_used, mut mem_cached_val) = mem_stats(&mem, zfs_arc);
        if let Some(cg_dir) = self.in_container.then(container_cgroup_dir).flatten() {
            let mut max_buf = [0u8; 64];
            let mut cur_buf = [0u8; 64];
            let cg_max = read_small_str(cg_dir.join("memory.max"), &mut max_buf).unwrap_or("");
            let cg_cur = read_small_str(cg_dir.join("memory.current"), &mut cur_buf).unwrap_or("");
            let cg_stat = if read_into(cg_dir.join("memory.stat"), &mut self.buf) {
                self.buf.as_str()
            } else {
                ""
            };
            (mem_total, mem_used, mem_cached_val) =
                apply_cgroup_mem((mem_total, mem_used, mem_cached_val), cg_max, cg_cur, cg_stat);
        }
        let mem_cached = (mem_total > 0).then_some(mem_cached_val);
        let (swap_total, swap_used) = swap_used(&mem);

        let (disk_total, disk_used, disks) = if read_into("/proc/self/mounts", &mut self.buf) {
            scan_disks(&self.buf, Path::new(SYS_BTRFS))
        } else {
            (0, 0, Vec::new())
        };

        let (disk_read, disk_write) = self.disk_io_rate(now);

        let (boot_id, rx_total, tx_total, rx, tx) = if read_into("/proc/net/dev", &mut self.buf) {
            // Take temporary ownership of `self.buf` so `counted` can borrow slices
            // from it while `self` mutates `iface_cache` and `prev_net`, then put it back.
            let dev_buf = std::mem::take(&mut self.buf);
            let sys_net = Path::new(SYS_NET);
            let counted: Vec<(&str, u64, u64)> = net_dev(&dev_buf)
                .filter(|(name, ..)| self.ifaces.counts_cached(sys_net, name, &mut self.iface_cache))
                .collect();
            let (rx_t, tx_t) = totals(&counted);
            let bid = epoch(&self.raw_boot_id, counted.iter().map(|(name, ..)| *name));
            let (r, t) = self.net_rate(&counted, now);
            self.buf = dev_buf;
            (bid, rx_t, tx_t, r, t)
        } else {
            let bid = epoch(&self.raw_boot_id, std::iter::empty());
            (bid, 0, 0, 0, 0)
        };

        let (tcp, udp) = self.conn_counts_buffered();
        let uptime_secs = uptime();
        let load = loadavg();
        let (cpu, cpu_iowait, cpu_steal) = self.cpu_metrics();
        let temp = read_temp_sensors(&self.temp_tier1, &self.temp_tier2);

        Metrics {
            boot_id,
            iface: self.ifaces.spec.clone(),
            uptime: uptime_secs,
            cpu,
            cpu_steal,
            cpu_iowait,
            load,
            mem_total,
            mem_used,
            mem_cached,
            swap_total,
            swap_used,
            disk_total,
            disk_used,
            disk_read,
            disk_write,
            disks,
            net_rx_total: rx_total,
            net_tx_total: tx_total,
            net_rx: rx,
            net_tx: tx,
            tcp,
            udp,
            procs: proc_count(),
            temp,
        }
    }

    #[cfg(test)]
    fn cpu_percent(&mut self) -> f32 {
        self.cpu_metrics().0
    }

    /// Reads the first 512 bytes of `/proc/stat` onto the stack and computes
    /// `(busy %, iowait %, steal %)` deltas since the previous sample.
    fn cpu_metrics(&mut self) -> (f32, Option<f32>, Option<f32>) {
        let Some(now) = cpu_stat_stack() else {
            return (0.0, None, None);
        };
        let out = match self.prev_cpu {
            Some(prev) => cpu_deltas(prev, now),
            None => (0.0, Some(0.0), now.steal.map(|_| 0.0)),
        };
        self.prev_cpu = Some(now);
        out
    }

    /// Updates `prev_net` in-place without reallocating the HashMap or cloning
    /// interface names already present.
    fn net_rate(&mut self, counted: &[(&str, u64, u64)], now: Instant) -> (u64, u64) {
        let rate = match self.prev_net_at {
            Some(t) => {
                let secs = now.saturating_duration_since(t).as_secs_f64();
                let (rx, tx) = counted
                    .iter()
                    .filter_map(|(name, rx, tx)| {
                        let &(prx, ptx, _) = self.prev_net.get(*name)?;
                        Some((rx.saturating_sub(prx), tx.saturating_sub(ptx)))
                    })
                    .fold((0u64, 0u64), |(a, b), (r, t)| (a.saturating_add(r), b.saturating_add(t)));
                if secs <= 0.0 {
                    (0, 0)
                } else {
                    ((rx as f64 / secs) as u64, (tx as f64 / secs) as u64)
                }
            }
            None => (0, 0),
        };
        self.prev_net_at = Some(now);
        self.net_gen = self.net_gen.wrapping_add(1);
        let g = self.net_gen;
        for &(name, rx, tx) in counted {
            if let Some(slot) = self.prev_net.get_mut(name) {
                *slot = (rx, tx, g);
            } else {
                self.prev_net.insert(name.to_owned(), (rx, tx, g));
            }
        }
        if self.prev_net.len() > counted.len() {
            self.prev_net.retain(|_, (_, _, seen)| *seen == g);
        }
        rate
    }

    fn disk_io_rate(&mut self, now: Instant) -> (Option<u64>, Option<u64>) {
        if !read_into("/proc/diskstats", &mut self.buf) {
            return (None, None);
        }
        let disk_buf = std::mem::take(&mut self.buf);
        let sys_block = Path::new(SYS_BLOCK);
        let mut matched = 0usize;
        let mut d_read_sectors = 0u64;
        let mut d_write_sectors = 0u64;
        self.disk_gen = self.disk_gen.wrapping_add(1);
        let g = self.disk_gen;

        for (name, rd_sec, wr_sec) in parse_diskstats(&disk_buf) {
            if !is_physical_whole_disk(sys_block, name, &mut self.block_cache) {
                continue;
            }
            matched += 1;
            if let Some(&(prd, pwr, _)) = self.prev_disk.get(name) {
                d_read_sectors = d_read_sectors.saturating_add(rd_sec.saturating_sub(prd));
                d_write_sectors = d_write_sectors.saturating_add(wr_sec.saturating_sub(pwr));
            }
            if let Some(slot) = self.prev_disk.get_mut(name) {
                *slot = (rd_sec, wr_sec, g);
            } else {
                self.prev_disk.insert(name.to_owned(), (rd_sec, wr_sec, g));
            }
        }
        if self.prev_disk.len() > matched {
            self.prev_disk.retain(|_, (_, _, seen)| *seen == g);
        }
        self.buf = disk_buf;

        if matched == 0 {
            self.prev_disk_at = None;
            return (None, None);
        }
        let out = match self.prev_disk_at {
            Some(t) => {
                let secs = now.saturating_duration_since(t).as_secs_f64();
                if secs <= 0.0 {
                    (Some(0), Some(0))
                } else {
                    let rd_bps = (d_read_sectors.saturating_mul(512) as f64 / secs) as u64;
                    let wr_bps = (d_write_sectors.saturating_mul(512) as f64 / secs) as u64;
                    (Some(rd_bps), Some(wr_bps))
                }
            }
            None => (Some(0), Some(0)),
        };
        self.prev_disk_at = Some(now);
        out
    }

    fn conn_counts_buffered(&mut self) -> (u32, u32) {
        let (tcp4, udp4) = if read_into("/proc/net/sockstat", &mut self.buf) {
            parse_sockstat_v4(&self.buf)
        } else {
            (0, 0)
        };
        let (tcp6, udp6) = if read_into("/proc/net/sockstat6", &mut self.buf) {
            parse_sockstat_v6(&self.buf)
        } else {
            (0, 0)
        };
        (tcp4.saturating_add(tcp6), udp4.saturating_add(udp6))
    }
}

fn loadavg() -> [f32; 3] {
    let mut raw = [0u8; 128];
    let Some(text) = read_small_str("/proc/loadavg", &mut raw) else {
        return [0.0; 3];
    };
    let mut it = text.split_ascii_whitespace();
    let mut next = || it.next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
    [next(), next(), next()]
}

fn uptime() -> u64 {
    let mut raw = [0u8; 64];
    read_small_str("/proc/uptime", &mut raw)
        .and_then(|t| t.split_ascii_whitespace().next()?.parse::<f64>().ok())
        .unwrap_or(0.0) as u64
}

fn read_into(path: impl AsRef<Path>, buf: &mut String) -> bool {
    buf.clear();
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    file.read_to_string(buf).is_ok()
}

fn read_small_str<'a>(path: impl AsRef<Path>, buf: &'a mut [u8]) -> Option<&'a str> {
    let mut file = fs::File::open(path).ok()?;
    let n = file.read(buf).ok()?;
    std::str::from_utf8(&buf[..n]).ok()
}

fn read_trim(path: impl AsRef<Path>) -> Option<String> {
    fs::read_to_string(path).ok().map(|s| s.trim().to_owned())
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
struct MemInfo {
    total: u64,
    free: u64,
    available: Option<u64>,
    buffers: u64,
    cached: u64,
    sreclaimable: u64,
    shmem: u64,
    swap_total: u64,
    swap_free: u64,
}

/// Single-pass zero-allocation parser for `/proc/meminfo`.
fn parse_meminfo(text: &str) -> MemInfo {
    let mut m = MemInfo::default();
    for line in text.lines() {
        let Some((key, rest)) = line.split_once(':') else { continue };
        let parse_kb = || {
            rest.split_ascii_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .map(|kb| kb.saturating_mul(1024))
        };
        match key {
            "MemTotal" => {
                if let Some(v) = parse_kb() {
                    m.total = v;
                }
            }
            "MemFree" => {
                if let Some(v) = parse_kb() {
                    m.free = v;
                }
            }
            "MemAvailable" => m.available = parse_kb(),
            "Buffers" => {
                if let Some(v) = parse_kb() {
                    m.buffers = v;
                }
            }
            "Cached" => {
                if let Some(v) = parse_kb() {
                    m.cached = v;
                }
            }
            "SReclaimable" => {
                if let Some(v) = parse_kb() {
                    m.sreclaimable = v;
                }
            }
            "Shmem" => {
                if let Some(v) = parse_kb() {
                    m.shmem = v;
                }
            }
            "SwapTotal" => {
                if let Some(v) = parse_kb() {
                    m.swap_total = v;
                }
            }
            "SwapFree" => {
                if let Some(v) = parse_kb() {
                    m.swap_free = v;
                }
            }
            _ => {}
        }
    }
    m
}

/// Extracts shrinkable ZFS ARC bytes (`size.saturating_sub(c_min)`) from
/// `/proc/spl/kstat/zfs/arcstats`.
fn parse_zfs_arc(text: &str) -> u64 {
    let mut size = 0u64;
    let mut c_min = 0u64;
    for line in text.lines() {
        let mut it = line.split_ascii_whitespace();
        let Some(name) = it.next() else { continue };
        match name {
            "size" => {
                let _ty = it.next();
                if let Some(v) = it.next().and_then(|s| s.parse::<u64>().ok()) {
                    size = v;
                }
            }
            "c_min" => {
                let _ty = it.next();
                if let Some(v) = it.next().and_then(|s| s.parse::<u64>().ok()) {
                    c_min = v;
                }
            }
            _ => {}
        }
    }
    size.saturating_sub(c_min)
}

#[cfg(test)]
fn mem_used(m: &MemInfo) -> (u64, u64) {
    let (total, used, _) = mem_stats(m, 0);
    (total, used)
}

/// Returns `(mem_total, mem_used, mem_cached)` accounting for shrinkable ZFS ARC.
fn mem_stats(m: &MemInfo, zfs_arc: u64) -> (u64, u64, u64) {
    let total = m.total;
    if total == 0 {
        return (0, 0, 0);
    }
    let fallback_avail = m.free.saturating_add(m.buffers).saturating_add(m.cached);
    let raw_avail = m.available.unwrap_or(fallback_avail);
    let available = if raw_avail > total { m.free } else { raw_avail };
    let raw_used = total.saturating_sub(available);

    // OpenZFS allocates ARC in SUnreclaim, so Linux's MemAvailable excludes it.
    // If a kernel or LXCFS already folded ARC into MemAvailable (available >
    // MemFree + Buffers + Cached + SReclaimable), only deduct the remainder.
    let page_reclaimable =
        m.free.saturating_add(m.buffers).saturating_add(m.cached).saturating_add(m.sreclaimable);
    let already_counted = if m.available.is_some() && raw_avail <= total {
        available.saturating_sub(page_reclaimable)
    } else {
        0
    };
    let arc_deduct = zfs_arc.saturating_sub(already_counted);
    let used = raw_used.saturating_sub(arc_deduct);

    let base_cache =
        m.buffers.saturating_add(m.cached).saturating_add(m.sreclaimable).saturating_sub(m.shmem);
    let cached = base_cache.saturating_add(zfs_arc).min(total.saturating_sub(used));
    (total, used, cached)
}

fn swap_used(m: &MemInfo) -> (u64, u64) {
    (m.swap_total, m.swap_total.saturating_sub(m.swap_free))
}

/// Locates the container's cgroup v2 directory. Under `cgroupns=private` this
/// is `/sys/fs/cgroup`; under `--cgroupns=host` we follow `0::/<rel>` in
/// `/proc/self/cgroup` (ignoring systemd's `monitor-agent.service` sandbox).
fn container_cgroup_dir() -> Option<PathBuf> {
    let root = Path::new("/sys/fs/cgroup");
    if root.join("memory.max").exists() || root.join("cpu.max").exists() {
        return Some(root.to_path_buf());
    }
    let mut raw = [0u8; 256];
    let text = read_small_str("/proc/self/cgroup", &mut raw)?;
    for line in text.lines() {
        if let Some(rel) = line.strip_prefix("0::/") {
            let rel = rel.trim();
            if !rel.is_empty() && !rel.ends_with("monitor-agent.service") {
                let candidate = root.join(rel);
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// Adjusts `(mem_total, mem_used, mem_cached)` when a container's cgroup v2
/// `memory.max` sets a finite limit smaller than host physical RAM.
fn apply_cgroup_mem(
    host: (u64, u64, u64),
    mem_max_text: &str,
    mem_current_text: &str,
    mem_stat_text: &str,
) -> (u64, u64, u64) {
    let (host_total, host_used, host_cached) = host;
    let Ok(limit) = mem_max_text.trim().parse::<u64>() else {
        return host;
    };
    if limit == 0 || limit >= host_total {
        return host;
    }
    let Ok(current) = mem_current_text.trim().parse::<u64>() else {
        let used = host_used.min(limit);
        let cached = host_cached.min(limit.saturating_sub(used));
        return (limit, used, cached);
    };
    let reclaimable = parse_cgroup_mem_stat(mem_stat_text);
    let used = current.saturating_sub(reclaimable).min(limit);
    let cached = reclaimable.min(limit.saturating_sub(used));
    (limit, used, cached)
}

fn parse_cgroup_mem_stat(text: &str) -> u64 {
    let mut file = None;
    let mut inactive_file = 0u64;
    let mut active_file = 0u64;
    let mut slab_reclaimable = 0u64;
    let mut shmem = 0u64;

    for line in text.lines() {
        let mut it = line.split_ascii_whitespace();
        let Some(key) = it.next() else { continue };
        let mut parse_val = || it.next().and_then(|v| v.parse::<u64>().ok());
        match key {
            "file" => file = parse_val(),
            "inactive_file" => {
                if let Some(v) = parse_val() {
                    inactive_file = v;
                }
            }
            "active_file" => {
                if let Some(v) = parse_val() {
                    active_file = v;
                }
            }
            "slab_reclaimable" => {
                if let Some(v) = parse_val() {
                    slab_reclaimable = v;
                }
            }
            "shmem" => {
                if let Some(v) = parse_val() {
                    shmem = v;
                }
            }
            _ => {}
        }
    }
    let file_bytes = file.unwrap_or_else(|| inactive_file.saturating_add(active_file));
    file_bytes.saturating_add(slab_reclaimable).saturating_sub(shmem)
}

/// Applies cgroup v2 `cpu.max` (`<quota> <period>`) to cap reported CPU cores.
fn parse_cgroup_cpu_max(text: &str, host_cores: u32) -> u32 {
    let mut it = text.split_ascii_whitespace();
    let Some(quota_str) = it.next() else { return host_cores };
    if quota_str == "max" {
        return host_cores;
    }
    let Ok(quota) = quota_str.parse::<u64>() else { return host_cores };
    let period = it.next().and_then(|p| p.parse::<u64>().ok()).unwrap_or(100_000);
    if quota == 0 || period == 0 {
        return host_cores;
    }
    let limited = quota.div_ceil(period).clamp(1, u64::from(u32::MAX)) as u32;
    limited.min(host_cores.max(1))
}

#[cfg(test)]
fn busy_percent(prev: (u64, u64), now: (u64, u64)) -> f32 {
    let ((pt, pi), (total, idle)) = (prev, now);
    if total <= pt {
        return 0.0;
    }
    let dt = (total - pt) as f32;
    let di = idle.saturating_sub(pi) as f32;
    ((dt - di) / dt * 100.0).clamp(0.0, 100.0)
}

fn cpu_deltas(prev: CpuSample, now: CpuSample) -> (f32, Option<f32>, Option<f32>) {
    if now.total <= prev.total {
        return (0.0, Some(0.0), now.steal.map(|_| 0.0));
    }
    let dt = (now.total - prev.total) as f32;
    let di = now.idle.saturating_sub(prev.idle) as f32;
    let busy = ((dt - di) / dt * 100.0).clamp(0.0, 100.0);
    let iowait = (now.iowait.saturating_sub(prev.iowait) as f32 / dt * 100.0).clamp(0.0, 100.0);
    let steal = match (prev.steal, now.steal) {
        (Some(ps), Some(ns)) => Some((ns.saturating_sub(ps) as f32 / dt * 100.0).clamp(0.0, 100.0)),
        (_, Some(_)) => Some(0.0),
        _ => None,
    };
    (busy, Some(iowait), steal)
}

fn cpu_stat_stack() -> Option<CpuSample> {
    let mut buf = [0u8; 512];
    let text = read_small_str("/proc/stat", &mut buf)?;
    parse_cpu_stat(text)
}

fn parse_cpu_stat(text: &str) -> Option<CpuSample> {
    let line = text.lines().next()?.strip_prefix("cpu ")?;
    let mut vals = [0u64; 8];
    let mut count = 0usize;
    for field in line.split_ascii_whitespace().take(8) {
        vals[count] = field.parse().ok()?;
        count += 1;
    }
    if count < 5 {
        return None;
    }
    let total: u64 = vals[..count].iter().sum();
    let idle = vals[3].saturating_add(vals[4]);
    let iowait = vals[4];
    let steal = (count >= 8).then_some(vals[7]);
    Some(CpuSample { total, idle, iowait, steal })
}

#[cfg(test)]
fn parse_cpu_jiffies(text: &str) -> Option<(u64, u64)> {
    let s = parse_cpu_stat(text)?;
    Some((s.total, s.idle))
}

fn addresses() -> (String, String) {
    let transient = transient_v6(&fs::read_to_string("/proc/net/if_inet6").unwrap_or_default());
    let sys_net = Path::new(SYS_NET);
    let held: Vec<IpAddr> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| reportable_in(sys_net, &i.name, i.ip(), i.is_oper_up()))
        .map(|i| i.ip())
        .collect();
    pick(&held, &transient)
}

#[cfg(test)]
fn reportable(name: &str, ip: IpAddr, up: bool) -> bool {
    reportable_in(Path::new("/nonexistent"), name, ip, up)
}

fn reportable_in(sys: &Path, name: &str, ip: IpAddr, up: bool) -> bool {
    let link_local = match ip {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_unicast_link_local(),
    };
    up && !link_local && lends_address(name, ip) && !virtual_addr_iface(sys, name, ip)
}

fn lends_address(name: &str, ip: IpAddr) -> bool {
    match ip {
        IpAddr::V6(v6) if v6.segments()[..2] == [0x2606, 0x4700] => false,
        _ => !skip_iface(name) || (name.starts_with("wg") && ip.is_ipv6() && is_public(ip)),
    }
}

/// Filters out custom container/VM bridges (`brif` with no physical port) and
/// proxy TUN / virtual interfaces (`tun_flags` or device-less `ARPHRD_NONE`
/// such as `Meta`, `utun`, `mihomo`) via sysfs.
fn virtual_addr_iface(sys: &Path, name: &str, ip: IpAddr) -> bool {
    let dev = sys.join(name);
    if !dev.exists() {
        return false;
    }
    // Every TUN/TAP interface created via /dev/net/tun exposes `tun_flags`.
    if dev.join("tun_flags").exists() {
        return true;
    }
    // Custom virtual bridges (Docker custom networks, lxdbr0, incusbr0, etc.)
    // have `brif/` containing zero physical ports (`device`), whereas host
    // bridges such as Proxmox `vmbr0` enslave a real NIC (`brif/<nic>/device`).
    let brif = dev.join("brif");
    if brif.exists() {
        let bridges_phys_nic = fs::read_dir(&brif).is_ok_and(|entries| {
            entries.flatten().any(|e| sys.join(e.file_name()).join("device").exists())
        });
        if !bridges_phys_nic {
            return true;
        }
    }
    if !dev.join("device").exists() {
        let mut raw = [0u8; 32];
        let ty = read_small_str(dev.join("type"), &mut raw).map_or("", str::trim);
        if ty == "65534" && !(name.starts_with("wg") && ip.is_ipv6() && is_public(ip)) {
            return true;
        }
    }
    false
}

fn pick(held: &[IpAddr], transient: &[Ipv6Addr]) -> (String, String) {
    let best = |v6: bool| {
        held.iter()
            .filter(|ip| ip.is_ipv6() == v6)
            .min_by_key(|ip| (!is_public(**ip), matches!(ip, IpAddr::V6(a) if transient.contains(a))))
            .map_or_else(String::new, ToString::to_string)
    };
    (best(false), best(true))
}

fn transient_v6(text: &str) -> Vec<Ipv6Addr> {
    const TRANSIENT: u8 = 0x01 | 0x08 | 0x20 | 0x40;
    text.lines()
        .filter_map(|line| {
            let mut f = line.split_ascii_whitespace();
            let addr = u128::from_str_radix(f.next()?, 16).ok()?;
            let flags = u8::from_str_radix(f.nth(3)?, 16).ok()?;
            (flags & TRANSIENT != 0).then(|| Ipv6Addr::from(addr))
        })
        .collect()
}

pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || a == 0
                || a >= 224
                || (a == 100 && b & 0xc0 == 64)
                || (a == 192 && b == 0 && c == 0)
                || (a == 198 && b & 0xfe == 18))
        }
        IpAddr::V6(v6) => v6.segments()[0] & 0xe000 == 0x2000,
    }
}

fn totals(counted: &[(&str, u64, u64)]) -> (u64, u64) {
    counted.iter().fold((0, 0), |(rx, tx), (_, r, t)| (rx.saturating_add(*r), tx.saturating_add(*t)))
}

fn net_dev(text: &str) -> impl Iterator<Item = (&str, u64, u64)> {
    text.lines().skip(2).filter_map(|line| {
        let (name, rest) = line.split_once(':')?;
        let mut f = rest.split_ascii_whitespace().map(|v| v.parse::<u64>().ok());
        let rx = f.next()??;
        let tx = f.nth(7)??;
        Some((name.trim(), rx, tx))
    })
}

fn skip_iface(name: &str) -> bool {
    name.eq_ignore_ascii_case("meta") || SKIP_IFACES.iter().any(|p| name.starts_with(p))
}

fn is_stacked(name: &str) -> bool {
    name.contains('.') || ["bond", "br", "vlan", "vmbr", "pppoe-"].iter().any(|p| name.starts_with(p))
}

const SYS_NET: &str = "/sys/class/net";
const SYS_BLOCK: &str = "/sys/class/block";
const SYS_BTRFS: &str = "/sys/fs/btrfs";
const SYS_THERMAL: &str = "/sys/class/thermal";
const SYS_HWMON: &str = "/sys/class/hwmon";

const TUNNEL_TYPES: &[&str] = &["65534", "768", "769", "776", "778", "823"];
const TUNNEL_DEVTYPES: &[&str] = &["DEVTYPE=vxlan", "DEVTYPE=geneve"];
const STACKED_DEVTYPES: &[&str] = &["DEVTYPE=bridge", "DEVTYPE=bond"];

fn counted_elsewhere_cached(
    sys: &Path,
    name: &str,
    cache: &mut HashMap<String, (u32, bool)>,
) -> bool {
    let mut raw = [0u8; 32];
    let ifindex = read_small_str(sys.join(name).join("ifindex"), &mut raw)
        .and_then(|s| s.trim().parse::<u32>().ok());
    if let Some(idx) = ifindex {
        if let Some(&(cached_idx, cached_skip)) = cache.get(name) {
            if cached_idx == idx {
                return cached_skip;
            }
        }
        let skip = counted_elsewhere(sys, name);
        if cache.len() >= 256 {
            cache.clear();
        }
        cache.insert(name.to_owned(), (idx, skip));
        skip
    } else {
        counted_elsewhere(sys, name)
    }
}

fn counted_elsewhere(sys: &Path, name: &str) -> bool {
    let dev = sys.join(name);
    let read = |f: &str| fs::read_to_string(dev.join(f)).unwrap_or_default();
    let uevent = read("uevent");
    let devtype = |set: &[&str]| uevent.lines().any(|l| set.contains(&l));
    let stacked = devtype(STACKED_DEVTYPES)
        || fs::read_dir(&dev).is_ok_and(|mut entries| {
            entries.any(|e| e.is_ok_and(|e| e.file_name().as_encoded_bytes().starts_with(b"lower_")))
        });
    if stacked {
        return true;
    }
    if dev.join("device").exists() {
        return false;
    }
    dev.join("brport").exists() || TUNNEL_TYPES.contains(&read("type").trim()) || devtype(TUNNEL_DEVTYPES)
}

/// Parses `(dev_name, read_sectors, write_sectors)` from `/proc/diskstats`.
fn parse_diskstats(text: &str) -> impl Iterator<Item = (&str, u64, u64)> {
    text.lines().filter_map(|line| {
        let mut it = line.split_ascii_whitespace();
        let _major = it.next()?;
        let _minor = it.next()?;
        let name = it.next()?;
        let _rd_ios = it.next()?;
        let _rd_merges = it.next()?;
        let rd_sectors: u64 = it.next()?.parse().ok()?;
        let _rd_ticks = it.next()?;
        let _wr_ios = it.next()?;
        let _wr_merges = it.next()?;
        let wr_sectors: u64 = it.next()?.parse().ok()?;
        Some((name, rd_sectors, wr_sectors))
    })
}

/// Returns `true` only for whole physical block devices (not `loop*`, `ram*`,
/// `zram*`, `dm-*`, `md*`, and not partitions such as `sda1` or `nvme0n1p1`).
fn is_physical_whole_disk(sys_block: &Path, name: &str, cache: &mut HashMap<String, bool>) -> bool {
    if SKIP_BLOCK_PREFIXES.iter().any(|p| name.starts_with(p)) {
        return false;
    }
    if let Some(&cached) = cache.get(name) {
        return cached;
    }
    let blk = sys_block.join(name);
    let valid = !blk.join("partition").exists() && blk.join("device").exists();
    if cache.len() >= 256 {
        cache.clear();
    }
    cache.insert(name.to_owned(), valid);
    valid
}

/// Discovers `(tier1_cpu_soc_paths, tier2_fallback_paths)` in `/sys/class/thermal`
/// and `/sys/class/hwmon`.
fn discover_temp_sensors(sys_thermal: &Path, sys_hwmon: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut tier1 = Vec::new();
    let mut tier2 = Vec::new();
    let mut raw = [0u8; 64];

    if let Ok(entries) = fs::read_dir(sys_thermal) {
        for entry in entries.flatten() {
            if !entry.file_name().as_encoded_bytes().starts_with(b"thermal_zone") {
                continue;
            }
            let dir = entry.path();
            let temp_path = dir.join("temp");
            if !temp_path.exists() {
                continue;
            }
            let Some(ty) = read_small_str(dir.join("type"), &mut raw) else { continue };
            let kind = ty.trim().to_ascii_lowercase();
            if is_primary_thermal_type(&kind) {
                tier1.push(temp_path);
            } else if kind == "acpitz" {
                tier2.push(temp_path);
            }
        }
    }

    if let Ok(entries) = fs::read_dir(sys_hwmon) {
        for entry in entries.flatten() {
            if !entry.file_name().as_encoded_bytes().starts_with(b"hwmon") {
                continue;
            }
            let dir = entry.path();
            let Some(nm) = read_small_str(dir.join("name"), &mut raw) else { continue };
            let name = nm.trim().to_ascii_lowercase();
            let target = if is_primary_hwmon_name(&name) {
                &mut tier1
            } else if name == "acpitz" {
                &mut tier2
            } else {
                continue;
            };
            if let Ok(files) = fs::read_dir(&dir) {
                for f in files.flatten() {
                    let fname = f.file_name();
                    let bytes = fname.as_encoded_bytes();
                    if bytes.starts_with(b"temp") && bytes.ends_with(b"_input") {
                        target.push(f.path());
                    }
                }
            }
        }
    }

    (tier1, tier2)
}

fn is_primary_thermal_type(kind: &str) -> bool {
    matches!(
        kind,
        "x86_pkg_temp" | "cpu-thermal" | "cpu_thermal" | "soc_thermal" | "soc-thermal" | "tcpu"
    ) || kind.contains("cpu")
        || kind.contains("pkg")
        || kind.contains("soc")
}

fn is_primary_hwmon_name(name: &str) -> bool {
    matches!(
        name,
        "coretemp"
            | "k10temp"
            | "zenpower"
            | "zenergy"
            | "cpu_thermal"
            | "cpu-thermal"
            | "soc_thermal"
            | "soc-thermal"
    )
}

fn read_temp_sensors(tier1: &[PathBuf], tier2: &[PathBuf]) -> Option<f32> {
    max_valid_temp(tier1).or_else(|| max_valid_temp(tier2))
}

fn max_valid_temp(paths: &[PathBuf]) -> Option<f32> {
    let mut best: Option<f32> = None;
    let mut raw = [0u8; 32];
    for path in paths {
        let Some(text) = read_small_str(path, &mut raw) else { continue };
        let Ok(milli) = text.trim().parse::<i64>() else { continue };
        let celsius = milli as f32 / 1000.0;
        if (1.0..=150.0).contains(&celsius) {
            best = Some(best.map_or(celsius, |prev| prev.max(celsius)));
        }
    }
    best
}

fn skip_fstype(fstype: &str) -> bool {
    SKIP_FSTYPES.iter().any(|s| fstype == *s || fstype.strip_prefix(s).is_some_and(|r| r.starts_with('.')))
}

/// Iterator over `(dev, mount, fstype)` columns without allocating a `Vec` per line.
fn mount_rows(text: &str) -> impl Iterator<Item = (&str, &str, &str)> {
    text.lines().filter_map(|line| {
        let mut it = line.split_whitespace();
        Some((it.next()?, it.next()?, it.next()?))
    })
}

fn unescape_mount(mount: &str) -> String {
    if mount.contains("\\040") {
        mount.replace("\\040", " ")
    } else {
        mount.to_owned()
    }
}

fn parse_mounts(text: &str) -> Vec<String> {
    real_mounts(text).into_iter().map(|(_, mount)| mount).collect()
}

fn real_mounts(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let rows: Vec<(&str, &str, &str)> = mount_rows(text).collect();
    let top: HashMap<&str, usize> = rows.iter().enumerate().map(|(i, &(_, mount, _))| (mount, i)).collect();
    for (i, &(dev, mount, fstype)) in rows.iter().enumerate() {
        if top.get(mount) != Some(&i) {
            continue;
        }
        if skip_fstype(fstype) {
            continue;
        }
        if !dev.starts_with('/') && fstype != "zfs" && fstype != "btrfs" {
            continue;
        }
        if fstype == "zfs" && dev.contains('@') {
            continue;
        }
        let key = dev.split('/').next().filter(|_| fstype == "zfs").unwrap_or(dev);
        if out.iter().any(|(k, _)| k == key) {
            continue;
        }
        out.push((key.to_owned(), unescape_mount(mount)));
    }
    if out.is_empty() && top.get("/").is_some_and(|&i| matches!(rows[i].2, "overlay" | "fuse.fuse-overlayfs"))
    {
        out.push(("/".to_owned(), "/".to_owned()));
    }
    out
}

pub fn shadowed_mounts(text: &str) -> Vec<String> {
    let rows: Vec<(&str, &str, &str)> = mount_rows(text).collect();
    rows.iter()
        .enumerate()
        .filter(|(i, (dev, mount, fstype))| {
            dev.starts_with('/')
                && !skip_fstype(fstype)
                && rows[i + 1..]
                    .iter()
                    .find(|(_, m, _)| m == mount)
                    .is_some_and(|(_, _, top)| skip_fstype(top))
        })
        .map(|(_, (_, mount, _))| unescape_mount(mount))
        .collect()
}

pub fn hidden_mounts(host: &str, own: &str) -> Vec<String> {
    let reachable: Vec<String> = real_mounts(own).into_iter().map(|(dev, _)| dev).collect();
    real_mounts(host).into_iter().filter(|(dev, _)| !reachable.contains(dev)).map(|(_, m)| m).collect()
}

pub fn unreadable_mounts(text: &str) -> Vec<(String, rustix::io::Errno)> {
    parse_mounts(text)
        .into_iter()
        .filter_map(|m| rustix::fs::statvfs(m.as_str()).err().map(|e| (m, e)))
        .collect()
}

#[derive(Clone, Copy, Debug)]
struct FsStat {
    total: u64,
    used: u64,
    avail: u64,
    fsid: u64,
}

fn statvfs_fs(mount: &str) -> Option<FsStat> {
    let s = rustix::fs::statvfs(mount).ok()?;
    let bs = if s.f_frsize > 0 { s.f_frsize } else { s.f_bsize };
    Some(FsStat {
        total: s.f_blocks.saturating_mul(bs),
        used: s.f_blocks.saturating_sub(s.f_bfree).saturating_mul(bs),
        avail: s.f_bavail.saturating_mul(bs),
        fsid: s.f_fsid,
    })
}

/// Maps `/dev/<block>` -> `btrfs:<uuid>` by scanning `/sys/fs/btrfs/<uuid>/devices`
/// so multi-device Btrfs pools mounted via different member devices are counted once.
fn btrfs_device_map(sys_btrfs: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(entries) = fs::read_dir(sys_btrfs) else { return map };
    for entry in entries.flatten() {
        let uuid_os = entry.file_name();
        let Some(uuid) = uuid_os.to_str() else { continue };
        let devs_dir = entry.path().join("devices");
        let Ok(devs) = fs::read_dir(devs_dir) else { continue };
        let tag = format!("btrfs:{uuid}");
        for dev in devs.flatten() {
            if let Some(dev_name) = dev.file_name().to_str() {
                map.insert(format!("/dev/{dev_name}"), tag.clone());
            }
        }
    }
    map
}

fn scan_disks(mounts_text: &str, sys_btrfs: &Path) -> (u64, u64, Vec<DiskMount>) {
    scan_disks_with(mounts_text, sys_btrfs, statvfs_fs)
}

fn scan_disks_with(
    mounts_text: &str,
    sys_btrfs: &Path,
    mut stat_fn: impl FnMut(&str) -> Option<FsStat>,
) -> (u64, u64, Vec<DiskMount>) {
    let rows: Vec<(&str, &str, &str)> = mount_rows(mounts_text).collect();
    let top: HashMap<&str, usize> = rows.iter().enumerate().map(|(i, &(_, mount, _))| (mount, i)).collect();
    let has_btrfs = rows.iter().any(|&(_, _, fstype)| fstype == "btrfs");
    let btrfs_devs = if has_btrfs { btrfs_device_map(sys_btrfs) } else { HashMap::new() };

    let mut seen_devs: HashSet<String> = HashSet::new();
    let mut seen_btrfs_fsids: HashSet<u64> = HashSet::new();
    let mut seen_zfs_datasets: HashSet<&str> = HashSet::new();
    // Preserve pool discovery order: (pool_name, primary_mount, sum_used, max_avail).
    let mut zfs_pools: Vec<(String, String, u64, u64)> = Vec::new();
    let mut disk_total = 0u64;
    let mut disk_used = 0u64;
    let mut disks: Vec<DiskMount> = Vec::new();

    for (i, &(dev, raw_mount, fstype)) in rows.iter().enumerate() {
        if top.get(raw_mount) != Some(&i) {
            continue;
        }
        if skip_fstype(fstype) {
            continue;
        }
        if !dev.starts_with('/') && fstype != "zfs" && fstype != "btrfs" {
            continue;
        }
        if fstype == "zfs" && dev.contains('@') {
            continue;
        }

        let mount = unescape_mount(raw_mount);
        if fstype == "zfs" {
            if !seen_zfs_datasets.insert(dev) {
                continue;
            }
            let Some(st) = stat_fn(&mount) else { continue };
            let pool = dev.split('/').next().unwrap_or(dev);
            if let Some(entry) = zfs_pools.iter_mut().find(|(p, ..)| p == pool) {
                entry.2 = entry.2.saturating_add(st.used);
                entry.3 = entry.3.max(st.avail);
                if mount.len() < entry.1.len() {
                    entry.1 = mount;
                }
            } else {
                zfs_pools.push((pool.to_owned(), mount, st.used, st.avail));
            }
        } else if fstype == "btrfs" {
            let key = btrfs_devs.get(dev).map_or(dev, String::as_str);
            if seen_devs.contains(key) {
                continue;
            }
            let Some(st) = stat_fn(&mount) else { continue };
            if st.fsid != 0 && !seen_btrfs_fsids.insert(st.fsid) {
                continue;
            }
            seen_devs.insert(key.to_owned());
            disk_total = disk_total.saturating_add(st.total);
            disk_used = disk_used.saturating_add(st.used);
            if st.total > MIN_DISK_MOUNT_BYTES {
                disks.push(DiskMount { mount, fs: fstype.to_owned(), total: st.total, used: st.used });
            }
        } else {
            if seen_devs.contains(dev) {
                continue;
            }
            let Some(st) = stat_fn(&mount) else { continue };
            seen_devs.insert(dev.to_owned());
            disk_total = disk_total.saturating_add(st.total);
            disk_used = disk_used.saturating_add(st.used);
            if st.total > MIN_DISK_MOUNT_BYTES {
                disks.push(DiskMount { mount, fs: fstype.to_owned(), total: st.total, used: st.used });
            }
        }
    }

    for (_, mount, used, avail) in zfs_pools {
        let total = used.saturating_add(avail);
        disk_total = disk_total.saturating_add(total);
        disk_used = disk_used.saturating_add(used);
        if total > MIN_DISK_MOUNT_BYTES {
            disks.push(DiskMount { mount, fs: "zfs".to_owned(), total, used });
        }
    }

    if seen_devs.is_empty() && disk_total == 0 {
        if let Some(&i) =
            top.get("/").filter(|&&i| matches!(rows[i].2, "overlay" | "fuse.fuse-overlayfs"))
        {
            if let Some(st) = stat_fn("/") {
                disk_total = st.total;
                disk_used = st.used;
                if st.total > MIN_DISK_MOUNT_BYTES {
                    disks.push(DiskMount {
                        mount: "/".to_owned(),
                        fs: rows[i].2.to_owned(),
                        total: st.total,
                        used: st.used,
                    });
                }
            }
        }
    }

    disks.sort_by(|a, b| a.mount.cmp(&b.mount));
    disks.truncate(MAX_DISK_MOUNTS);
    (disk_total, disk_used, disks)
}

#[cfg(test)]
fn disk_usage(mounts: &[String]) -> (u64, u64) {
    let mut total = 0u64;
    let mut used = 0u64;
    for m in mounts {
        let Some(st) = statvfs_fs(m.as_str()) else { continue };
        total = total.saturating_add(st.total);
        used = used.saturating_add(st.used);
    }
    (total, used)
}

fn parse_sockstat_key(text: &str, prefix: &str, key: &str) -> u32 {
    text.lines()
        .find_map(|line| {
            let mut fields = line.strip_prefix(prefix)?.split_ascii_whitespace();
            while let Some(word) = fields.next() {
                if word == key {
                    return fields.next()?.parse::<u32>().ok();
                }
            }
            None
        })
        .unwrap_or(0)
}

fn parse_sockstat_v4(v4: &str) -> (u32, u32) {
    let tcp = parse_sockstat_key(v4, "TCP:", "inuse").saturating_add(parse_sockstat_key(v4, "TCP:", "tw"));
    let udp = parse_sockstat_key(v4, "UDP:", "inuse");
    (tcp, udp)
}

fn parse_sockstat_v6(v6: &str) -> (u32, u32) {
    (parse_sockstat_key(v6, "TCP6:", "inuse"), parse_sockstat_key(v6, "UDP6:", "inuse"))
}

#[cfg(test)]
fn parse_sockstat(v4: &str, v6: &str) -> (u32, u32) {
    let (t4, u4) = parse_sockstat_v4(v4);
    let (t6, u6) = parse_sockstat_v6(v6);
    (t4.saturating_add(t6), u4.saturating_add(u6))
}

/// Counts numeric PID directories in `/proc` directly from raw `getdents64`
/// entry bytes via `rustix::fs::Dir`, eliminating thousands of `OsString`
/// allocations per second.
fn proc_count() -> u32 {
    use rustix::fs::{openat, Dir, Mode, OFlags, CWD};

    let Ok(fd) = openat(CWD, c"/proc", OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())
    else {
        return 0;
    };
    let Ok(dir) = Dir::read_from(&fd) else {
        return 0;
    };
    let mut count = 0u32;
    for entry in dir.flatten() {
        let bytes = entry.file_name().to_bytes();
        if !bytes.is_empty() && bytes.iter().all(u8::is_ascii_digit) {
            count = count.saturating_add(1);
        }
    }
    count
}

fn cpuinfo(buf: &mut String) -> (String, u32) {
    if !read_into("/proc/cpuinfo", buf) {
        return ("unknown".into(), 1);
    }
    let name = buf
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            matches!(k.trim(), "model name" | "Model" | "cpu model").then(|| v.trim().to_owned())
        })
        .or_else(|| arm_cpu_name(buf))
        .unwrap_or_else(|| "unknown".into());
    let cores = buf.lines().filter(|l| l.starts_with("processor")).count().max(1) as u32;
    (name, cores)
}

const ARM_CPUS: &[(u32, &str, Parts)] = &[
    (
        0x41,
        "ARM",
        &[
            (0xd02, "Cortex-A34"),
            (0xd03, "Cortex-A53"),
            (0xd04, "Cortex-A35"),
            (0xd05, "Cortex-A55"),
            (0xd06, "Cortex-A65"),
            (0xd07, "Cortex-A57"),
            (0xd08, "Cortex-A72"),
            (0xd09, "Cortex-A73"),
            (0xd0a, "Cortex-A75"),
            (0xd0b, "Cortex-A76"),
            (0xd0c, "Neoverse-N1"),
            (0xd0d, "Cortex-A77"),
            (0xd0e, "Cortex-A76AE"),
            (0xd40, "Neoverse-V1"),
            (0xd41, "Cortex-A78"),
            (0xd42, "Cortex-A78AE"),
            (0xd43, "Cortex-A65AE"),
            (0xd44, "Cortex-X1"),
            (0xd46, "Cortex-A510"),
            (0xd47, "Cortex-A710"),
            (0xd48, "Cortex-X2"),
            (0xd49, "Neoverse-N2"),
            (0xd4a, "Neoverse-E1"),
            (0xd4b, "Cortex-A78C"),
            (0xd4c, "Cortex-X1C"),
            (0xd4d, "Cortex-A715"),
            (0xd4e, "Cortex-X3"),
            (0xd4f, "Neoverse-V2"),
            (0xd80, "Cortex-A520"),
            (0xd81, "Cortex-A720"),
            (0xd82, "Cortex-X4"),
            (0xd83, "Neoverse-V3AE"),
            (0xd84, "Neoverse-V3"),
            (0xd85, "Cortex-X925"),
            (0xd87, "Cortex-A725"),
            (0xd88, "Cortex-A520AE"),
            (0xd89, "Cortex-A720AE"),
            (0xd8a, "C1-Nano"),
            (0xd8b, "C1-Pro"),
            (0xd8c, "C1-Ultra"),
            (0xd8e, "Neoverse-N3"),
            (0xd8f, "Cortex-A320"),
            (0xd90, "C1-Premium"),
        ],
    ),
    (0x42, "Broadcom", &[(0x100, "Brahma-B53"), (0x516, "ThunderX2")]),
    (
        0x43,
        "Cavium",
        &[
            (0x0a0, "ThunderX"),
            (0x0a1, "ThunderX-88XX"),
            (0x0a2, "ThunderX-81XX"),
            (0x0a3, "ThunderX-83XX"),
            (0x0af, "ThunderX2-99xx"),
            (0x0b0, "OcteonTX2"),
            (0x0b1, "OcteonTX2-98XX"),
            (0x0b2, "OcteonTX2-96XX"),
            (0x0b3, "OcteonTX2-95XX"),
            (0x0b4, "OcteonTX2-95XXN"),
            (0x0b5, "OcteonTX2-95XXMM"),
            (0x0b6, "OcteonTX2-95XXO"),
            (0x0b8, "ThunderX3-T110"),
        ],
    ),
    (0x46, "FUJITSU", &[(0x001, "A64FX"), (0x003, "MONAKA")]),
    (
        0x48,
        "HiSilicon",
        &[
            (0xd01, "Kunpeng-920"),
            (0xd02, "Kunpeng-920"),
            (0xd03, "Kunpeng-920"),
            (0xd06, "Kunpeng-950"),
            (0xd22, "Kunpeng-920"),
            (0xd40, "Cortex-A76"),
            (0xd41, "Cortex-A77"),
        ],
    ),
    (0x4e, "NVIDIA", &[(0x000, "Denver"), (0x003, "Denver-2"), (0x004, "Carmel"), (0x010, "Olympus")]),
    (0x50, "APM", &[(0x000, "X-Gene")]),
    (
        0x51,
        "Qualcomm",
        &[
            (0x001, "Oryon"),
            (0x002, "Oryon-2"),
            (0x201, "Kryo"),
            (0x205, "Kryo"),
            (0x211, "Kryo"),
            (0x800, "Falkor-V1/Kryo"),
            (0x801, "Kryo-V2"),
            (0x802, "Kryo-3XX-Gold"),
            (0x803, "Kryo-3XX-Silver"),
            (0x804, "Kryo-4XX-Gold"),
            (0x805, "Kryo-4XX-Silver"),
            (0xc00, "Falkor"),
            (0xc01, "Saphira"),
        ],
    ),
    (
        0x53,
        "Samsung",
        &[(0x001, "exynos-m1"), (0x002, "exynos-m3"), (0x003, "exynos-m4"), (0x004, "exynos-m5")],
    ),
    (
        0x61,
        "Apple",
        &[
            (0x022, "Icestorm-M1"),
            (0x023, "Firestorm-M1"),
            (0x024, "Icestorm-M1-Pro"),
            (0x025, "Firestorm-M1-Pro"),
            (0x028, "Icestorm-M1-Max"),
            (0x029, "Firestorm-M1-Max"),
            (0x032, "Blizzard-M2"),
            (0x033, "Avalanche-M2"),
            (0x034, "Blizzard-M2-Pro"),
            (0x035, "Avalanche-M2-Pro"),
            (0x038, "Blizzard-M2-Max"),
            (0x039, "Avalanche-M2-Max"),
        ],
    ),
    (0x6d, "Microsoft", &[(0xd49, "Azure-Cobalt-100")]),
    (
        0x70,
        "Phytium",
        &[
            (0x303, "FTC310"),
            (0x660, "FTC660"),
            (0x661, "FTC661"),
            (0x662, "FTC662"),
            (0x663, "FTC663"),
            (0x664, "FTC664"),
            (0x862, "FTC862"),
        ],
    ),
    (0xc0, "Ampere", &[(0xac3, "Ampere-1"), (0xac4, "Ampere-1a")]),
];

type Parts = &'static [(u32, &'static str)];

fn arm_cpu_name(text: &str) -> Option<String> {
    let hex = |v: &str| u32::from_str_radix(v.trim().trim_start_matches("0x"), 16).ok();
    let mut vendor = None;
    let mut names: Vec<&str> = Vec::new();
    for (key, value) in text.lines().filter_map(|l| l.split_once(':')) {
        match key.trim() {
            "CPU implementer" => vendor = hex(value).and_then(|id| ARM_CPUS.iter().find(|(v, ..)| *v == id)),
            "CPU part" => {
                let Some((_, vendor, parts)) = vendor else { continue };
                let part = hex(value);
                let name = parts.iter().find(|(p, _)| Some(*p) == part).map_or(*vendor, |(_, n)| *n);
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            _ => {}
        }
    }
    (!names.is_empty()).then(|| names.join("/"))
}

fn os_pretty_name() -> String {
    ["/etc/os-release", "/usr/lib/os-release"]
        .into_iter()
        .find_map(|path| fs::read_to_string(path).ok())
        .and_then(|t| {
            t.lines().find_map(|l| Some(l.strip_prefix("PRETTY_NAME=")?.trim_matches(['"', '\'']).to_owned()))
        })
        .unwrap_or_else(|| "Linux".into())
}

#[cfg(test)]
fn virtualization() -> String {
    let mounts = fs::read_to_string("/proc/self/mounts").unwrap_or_default();
    container(Path::new("/"), &mounts)
        .or_else(|| hypervisor().map(Into::into))
        .unwrap_or_else(|| "none".into())
}

fn container(root: &Path, mounts: &str) -> Option<String> {
    let has = |path: &str| root.join(path).exists();
    if has("proc/vz") && !has("proc/bc") {
        return Some("openvz".into());
    }
    if let Some(name) = read_trim(root.join("run/systemd/container")).filter(|n| !n.is_empty()) {
        return Some(name);
    }
    if has(".dockerenv") {
        return Some("docker".into());
    }
    if has("run/.containerenv") {
        return Some("podman".into());
    }
    if has("var/run/secrets/kubernetes.io") {
        return Some("container".into());
    }
    mount_rows(mounts)
        .any(|(_, mount, fstype)| fstype == "fuse.lxcfs" && mount.starts_with("/proc/"))
        .then(|| "lxc".into())
}

fn hypervisor() -> Option<&'static str> {
    if Path::new("/proc/xen").exists() || Path::new("/sys/hypervisor/type").exists() {
        return Some("xen");
    }
    platform_hypervisor()
}

#[cfg(target_arch = "x86_64")]
fn platform_hypervisor() -> Option<&'static str> {
    use std::arch::x86_64::__cpuid;
    if __cpuid(1).ecx >> 31 == 0 {
        return None;
    }
    let leaf = __cpuid(0x4000_0000);
    let mut signature = [0; 12];
    for (bytes, reg) in signature.chunks_mut(4).zip([leaf.ebx, leaf.ecx, leaf.edx]) {
        bytes.copy_from_slice(&reg.to_le_bytes());
    }
    Some(match &signature {
        b"KVMKVMKVM\0\0\0" | b"Linux KVM Hv" => "kvm",
        b"TCGTCGTCGTCG" => "qemu",
        b"Microsoft Hv" => "hyper-v",
        b"VMwareVMware" => "vmware",
        b"VBoxVBoxVBox" => "virtualbox",
        b"XenVMMXenVMM" => "xen",
        b"bhyve bhyve " => "bhyve",
        _ => "vm",
    })
}

#[cfg(not(target_arch = "x86_64"))]
fn platform_hypervisor() -> Option<&'static str> {
    if Path::new("/sys/bus/acpi/devices/QEMU0002:00").exists() {
        return Some("kvm");
    }
    let dmi = ["product_name", "sys_vendor"]
        .map(|f| read_trim(format!("/sys/class/dmi/id/{f}")).unwrap_or_default().to_lowercase())
        .join(" ");
    [
        ("kvm", "kvm"),
        ("qemu", "kvm"),
        ("amazon ec2", "kvm"),
        ("google", "kvm"),
        ("microsoft", "hyper-v"),
        ("vmware", "vmware"),
    ]
    .into_iter()
    .find_map(|(word, name)| dmi.contains(word).then_some(name))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn figures_with_a_fraction_go_out_at_two_places_and_none_fields_are_omitted() {
        let m = Metrics {
            boot_id: String::new(),
            iface: String::new(),
            uptime: 0,
            cpu: 1.995,
            cpu_steal: Some(0.456),
            cpu_iowait: Some(2.104),
            load: [0.15, 0.12, 7.0],
            mem_total: 1024,
            mem_used: 512,
            mem_cached: Some(256),
            swap_total: 0,
            swap_used: 0,
            disk_total: 0,
            disk_used: 0,
            disk_read: None,
            disk_write: None,
            disks: Vec::new(),
            net_rx_total: 0,
            net_tx_total: 0,
            net_rx: 0,
            net_tx: 0,
            tcp: 0,
            udp: 0,
            procs: 0,
            temp: None,
        };
        let text = serde_json::to_value(&m).unwrap().to_string();
        assert!(text.contains(r#""cpu":2.0,"#), "{text}");
        assert!(text.contains(r#""cpu_steal":0.46,"#), "{text}");
        assert!(text.contains(r#""cpu_iowait":2.1,"#), "{text}");
        assert!(text.contains(r#""load":[0.15,0.12,7.0]"#), "{text}");
        assert!(text.contains(r#""mem_cached":256"#), "{text}");
        assert!(!text.contains("temp"), "missing sensor omits key rather than null: {text}");
        assert!(!text.contains("disk_read"), "missing diskstats omits key: {text}");
        assert!(!text.contains("disks"), "empty disks vector is omitted: {text}");
        assert!(!text.contains("null"), "report never emits null: {text}");
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("monitor-agent-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn memory_matches_free_not_sysinfo() {
        let m = parse_meminfo(
            "MemTotal:        4008884 kB\nMemFree:          602756 kB\nMemAvailable:    2947484 kB\n\
             Buffers:          129100 kB\nCached:          2351560 kB\nSReclaimable:     154008 kB\n\
             Shmem:              2176 kB\nSwapTotal:       1048572 kB\nSwapFree:         987264 kB\n\
             SwapCached:        13280 kB\n",
        );
        let (total, used, cached) = mem_stats(&m, 0);
        assert_eq!(total, 4008884 * 1024);
        assert_eq!(used, (4008884 - 2947484) * 1024, "must match the `free` used column");
        assert!(used < (total - m.cached), "page cache must not count as used");
        assert_eq!(cached, (129100 + 2351560 + 154008 - 2176) * 1024);
        assert!(used + cached <= total);

        let (st, su) = swap_used(&m);
        assert_eq!(st, 1048572 * 1024);
        assert_eq!(su, (1048572 - 987264) * 1024, "must match the `free` swap used column");
    }

    #[test]
    fn memory_falls_back_when_memavailable_is_absent_or_zero() {
        let m = parse_meminfo("MemTotal: 1000 kB\nMemFree: 200 kB\nBuffers: 100 kB\nCached: 300 kB\n");
        assert_eq!(mem_used(&m), (1000 * 1024, 400 * 1024));
        assert_eq!(mem_used(&MemInfo::default()), (0, 0));

        // Explicit MemAvailable: 0 kB under extreme pressure must not fall back.
        let zero_avail =
            parse_meminfo("MemTotal: 1000 kB\nMemFree: 10 kB\nMemAvailable: 0 kB\nCached: 200 kB\n");
        assert_eq!(mem_used(&zero_avail), (1000 * 1024, 1000 * 1024));
    }

    #[test]
    fn memory_ignores_a_memavailable_above_the_total() {
        let m = parse_meminfo("MemTotal: 1000000 kB\nMemFree: 300000 kB\nMemAvailable: 1200000 kB\n");
        assert_eq!(mem_used(&m), (1000000 * 1024, 700000 * 1024));
    }

    #[test]
    fn zfs_arc_shrinkable_bytes_are_deducted_from_used_and_counted_in_cached() {
        let arcstats = "13 1 0x01 96 4608 1000 2000\n\
                        name                            type data\n\
                        c_min                           4    1073741824\n\
                        c_max                           4    34359738368\n\
                        size                            4    17179869184\n";
        let zfs_arc = parse_zfs_arc(arcstats);
        assert_eq!(zfs_arc, 15 * 1024 * 1024 * 1024);

        // 32 GiB host: 8 GiB MemFree, 2 GiB Cached, 9.5 GiB MemAvailable, 15 GiB shrinkable ARC.
        let gib_kb = 1024 * 1024;
        let m = parse_meminfo(&format!(
            "MemTotal: {} kB\nMemFree: {} kB\nMemAvailable: {} kB\nBuffers: 0 kB\nCached: {} kB\n\
             SReclaimable: 0 kB\nShmem: 0 kB\n",
            32 * gib_kb,
            8 * gib_kb,
            9 * gib_kb + 512 * 1024,
            2 * gib_kb
        ));
        let (total, used, cached) = mem_stats(&m, zfs_arc);
        assert_eq!(total, 32 * 1024 * 1024 * 1024);
        // Without ZFS deduction used would be 22.5 GiB; deducting 15 GiB leaves 7.5 GiB.
        assert_eq!(used, (7 * 1024 + 512) * 1024 * 1024);
        assert_eq!(cached, 17 * 1024 * 1024 * 1024);
        assert!(used + cached <= total);
    }

    #[test]
    fn cgroup_v2_limits_override_host_memory_and_cpu_cores() {
        let host = (64 * 1024 * 1024 * 1024, 16 * 1024 * 1024 * 1024, 8 * 1024 * 1024 * 1024);
        // Unlimited ("max") leaves host values intact.
        assert_eq!(apply_cgroup_mem(host, "max\n", "1048576\n", ""), host);
        // Limit >= host_total (e.g. page-rounded i64::MAX) leaves host values intact.
        assert_eq!(apply_cgroup_mem(host, "9223372036854771712\n", "1048576\n", ""), host);

        // 2 GiB container limit, 700 MiB current, 200 MiB file cache + 50 MiB slab - 10 MiB shmem = 240 MiB reclaimable.
        let mib = 1024 * 1024;
        let stat = format!(
            "anon {}\nfile {}\nslab_reclaimable {}\nshmem {}\n",
            460 * mib,
            200 * mib,
            50 * mib,
            10 * mib
        );
        let (tot, used, cached) =
            apply_cgroup_mem(host, &format!("{}\n", 2048 * mib), &format!("{}\n", 700 * mib), &stat);
        assert_eq!(tot, 2048 * mib);
        assert_eq!(used, (700 - 240) * mib);
        assert_eq!(cached, 240 * mib);

        // CPU quota: "max", exact 2 cores, fractional 0.5 CPU -> 1 core, 2.5 CPUs -> 3 cores, capped at host cores.
        assert_eq!(parse_cgroup_cpu_max("max 100000\n", 16), 16);
        assert_eq!(parse_cgroup_cpu_max("200000 100000\n", 16), 2);
        assert_eq!(parse_cgroup_cpu_max("50000 100000\n", 16), 1);
        assert_eq!(parse_cgroup_cpu_max("250000 100000\n", 16), 3);
        assert_eq!(parse_cgroup_cpu_max("6400000 100000\n", 8), 8);
    }

    #[test]
    fn cpu_percent_iowait_and_steal_use_deltas() {
        assert_eq!(parse_cpu_jiffies("cpu  40 0 35 925 0 0 0 0 0 0\n"), Some((1000, 925)));
        assert_eq!(parse_cpu_jiffies("cpu  10 10 10 10 10 10 10 10 500 500\n"), Some((80, 20)));
        assert!(parse_cpu_jiffies("garbage").is_none());

        assert_eq!(busy_percent((1000, 925), (1100, 950)), 75.0);
        assert_eq!(busy_percent((1000, 925), (1100, 1025)), 0.0);
        assert_eq!(busy_percent((1000, 925), (500, 400)), 0.0);
        assert_eq!(Collector::default().cpu_percent(), 0.0);

        let s1 = parse_cpu_stat("cpu  100 0 50 800 30 0 0 20 0 0\n").unwrap();
        let s2 = parse_cpu_stat("cpu  160 0 60 890 50 0 0 40 0 0\n").unwrap();
        let (busy, iowait, steal) = cpu_deltas(s1, s2);
        assert_eq!(round2(busy), 45.0);
        assert_eq!(iowait.map(round2), Some(10.0));
        assert_eq!(steal.map(round2), Some(10.0));
    }

    #[test]
    fn diskstats_counts_whole_physical_disks_and_skips_partitions_and_virtual_devices() {
        let tmp = TempDir::new("block");
        let sys_block = tmp.0.clone();
        // Whole disks: sda, nvme0n1 (have `device`, no `partition`).
        for whole in ["sda", "nvme0n1"] {
            fs::create_dir_all(sys_block.join(whole).join("device")).unwrap();
        }
        // Partitions: sda1, nvme0n1p1 (have both `device` and `partition`).
        for part in ["sda1", "nvme0n1p1"] {
            let d = sys_block.join(part);
            fs::create_dir_all(d.join("device")).unwrap();
            fs::write(d.join("partition"), "1\n").unwrap();
        }
        // Virtual device without `device`.
        fs::create_dir_all(sys_block.join("virtblk0")).unwrap();

        let text = "\
   7       0 loop0 10 0 8000 1 0 0 0 0 0 0 0\n\
 252       0 zram0 10 0 8000 1 10 0 8000 1 0 0 0\n\
 253       0 dm-0 10 0 8000 1 10 0 8000 1 0 0 0\n\
   8       0 sda 100 0 200 10 50 0 400 20 0 0 0\n\
   8       1 sda1 100 0 200 10 50 0 400 20 0 0 0\n\
 259       0 nvme0n1 100 0 300 10 50 0 600 20 0 0 0\n\
 259       1 nvme0n1p1 100 0 300 10 50 0 600 20 0 0 0\n";

        let mut cache = HashMap::new();
        let counted: Vec<(&str, u64, u64)> = parse_diskstats(text)
            .filter(|(n, ..)| is_physical_whole_disk(&sys_block, n, &mut cache))
            .collect();
        assert_eq!(counted, vec![("sda", 200, 400), ("nvme0n1", 300, 600)]);
    }

    #[test]
    fn thermal_and_hwmon_sensors_prefer_cpu_package_and_filter_anomalies() {
        let tmp = TempDir::new("sensors");
        let thermal = tmp.0.join("thermal");
        let hwmon = tmp.0.join("hwmon");

        // acpitz with valid fallback 35.0 C and bogus 0 C / 200 C zones.
        let z0 = thermal.join("thermal_zone0");
        fs::create_dir_all(&z0).unwrap();
        fs::write(z0.join("type"), "acpitz\n").unwrap();
        fs::write(z0.join("temp"), "35000\n").unwrap();

        let z1 = thermal.join("thermal_zone1");
        fs::create_dir_all(&z1).unwrap();
        fs::write(z1.join("type"), "x86_pkg_temp\n").unwrap();
        fs::write(z1.join("temp"), "250000\n").unwrap(); // out-of-range > 150 C

        let (t1, t2) = discover_temp_sensors(&thermal, &hwmon);
        assert_eq!(read_temp_sensors(&t1, &t2).map(round2), Some(35.0));

        // Add k10temp hwmon with two inputs: 58.25 C and 64.75 C, plus bogus -50 C.
        let h0 = hwmon.join("hwmon0");
        fs::create_dir_all(&h0).unwrap();
        fs::write(h0.join("name"), "k10temp\n").unwrap();
        fs::write(h0.join("temp1_input"), "58250\n").unwrap();
        fs::write(h0.join("temp2_input"), "64750\n").unwrap();
        fs::write(h0.join("temp3_input"), "-50000\n").unwrap();

        let (t1, t2) = discover_temp_sensors(&thermal, &hwmon);
        assert_eq!(read_temp_sensors(&t1, &t2).map(round2), Some(64.75));
    }

    #[test]
    fn zfs_multi_dataset_and_btrfs_multi_device_dedup_and_disk_mounts() {
        let tmp = TempDir::new("btrfs");
        let sys_btrfs = tmp.0.clone();
        let uuid_devs = sys_btrfs.join("1111-2222").join("devices");
        fs::create_dir_all(&uuid_devs).unwrap();
        fs::write(uuid_devs.join("sdb1"), "").unwrap();
        fs::write(uuid_devs.join("sdc1"), "").unwrap();

        let mounts = "\
/dev/sda1 /boot/efi vfat rw 0 0\n\
/dev/sda2 / ext4 rw 0 0\n\
/dev/sdb1 /data btrfs rw,subvol=/@data 0 0\n\
/dev/sdc1 /backup btrfs rw,subvol=/@backup 0 0\n\
tank/root /tank zfs rw 0 0\n\
tank/vms /tank/vms zfs rw 0 0\n\
tank@snap /tank/.zfs/snapshot/snap zfs ro 0 0\n";

        let gib = 1024 * 1024 * 1024u64;
        let mib = 1024 * 1024u64;
        let (total, used, disks) = scan_disks_with(mounts, &sys_btrfs, |m| match m {
            "/boot/efi" => Some(FsStat { total: 32 * mib, used: 8 * mib, avail: 24 * mib, fsid: 1 }),
            "/" => Some(FsStat { total: 40 * gib, used: 10 * gib, avail: 28 * gib, fsid: 2 }),
            "/data" | "/backup" => {
                Some(FsStat { total: 500 * gib, used: 200 * gib, avail: 300 * gib, fsid: 99 })
            }
            // ZFS pool `tank` has 800 GiB shared avail; `tank/root` uses 50 GiB, `tank/vms` uses 150 GiB.
            "/tank" => Some(FsStat { total: 850 * gib, used: 50 * gib, avail: 800 * gib, fsid: 10 }),
            "/tank/vms" => Some(FsStat { total: 950 * gib, used: 150 * gib, avail: 800 * gib, fsid: 11 }),
            _ => None,
        });

        // Total = 32M (/boot/efi) + 40G (/) + 500G (btrfs once) + (50G + 150G + 800G = 1000G zfs tank).
        assert_eq!(total, 32 * mib + (40 + 500 + 1000) * gib);
        assert_eq!(used, 8 * mib + (10 + 200 + 200) * gib);

        // `disks` excludes /boot/efi (32 MiB <= 64 MiB) and is sorted by mount path.
        assert_eq!(
            disks,
            vec![
                DiskMount { mount: "/".into(), fs: "ext4".into(), total: 40 * gib, used: 10 * gib },
                DiskMount { mount: "/data".into(), fs: "btrfs".into(), total: 500 * gib, used: 200 * gib },
                DiskMount { mount: "/tank".into(), fs: "zfs".into(), total: 1000 * gib, used: 200 * gib },
            ]
        );
    }

    #[test]
    fn custom_bridges_and_proxy_tun_interfaces_do_not_lend_addresses() {
        let tmp = TempDir::new("addr-sys");
        let sys = tmp.0.clone();
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();

        // Proxy TUN interface named `eth_proxy` with `tun_flags`: excluded even with non-TUN name.
        fs::create_dir_all(sys.join("eth_proxy")).unwrap();
        fs::write(sys.join("eth_proxy").join("tun_flags"), "0x1001\n").unwrap();
        assert!(!reportable_in(&sys, "eth_proxy", ip("203.0.113.8"), true));

        // Common proxy TUN names (`Meta`, `utun0`, `mihomo`) excluded even without sysfs.
        for name in ["Meta", "meta", "utun", "utun0", "mihomo"] {
            assert!(!reportable(name, ip("198.19.0.1"), true), "{name}");
            assert!(!reportable(name, ip("203.0.113.9"), true), "{name}");
        }

        // Custom virtual bridge (`lxdbr0` / `mybr`) with `brif/` containing only virtual veth.
        fs::create_dir_all(sys.join("mybr").join("brif").join("veth123")).unwrap();
        fs::create_dir_all(sys.join("veth123")).unwrap();
        assert!(!reportable_in(&sys, "mybr", ip("10.20.30.1"), true));

        // Host bridge (`vmbr0`) enslaving a physical NIC (`eno1` with `device`) still reports host IP.
        fs::create_dir_all(sys.join("vmbr0").join("brif").join("eno1")).unwrap();
        fs::create_dir_all(sys.join("eno1").join("device")).unwrap();
        assert!(reportable_in(&sys, "vmbr0", ip("203.0.113.10"), true));
    }

    #[test]
    fn socket_counts_come_from_sockstat_not_the_connection_table() {
        let v4 = "sockets: used 226\nTCP: inuse 78 orphan 1 tw 7 alloc 85 mem 119\nUDP: inuse 2 mem 150\n";
        let v6 = "TCP6: inuse 1\nUDP6: inuse 4\n";
        assert_eq!(parse_sockstat(v4, v6), (86, 6));
        assert_eq!(parse_sockstat("", ""), (0, 0));
    }

    #[test]
    fn an_arm_cpu_is_named_from_its_implementer_and_part() {
        let core = |implementer: u32, part: u32| {
            format!("processor\t: 0\nCPU implementer\t: {implementer:#x}\nCPU part\t: {part:#x}\n")
        };
        let altra = "processor\t: 0\nBogoMIPS\t: 50.00\nFeatures\t: fp asimd evtstrm aes pmull sha1 sha2 crc32\n\
                     CPU implementer\t: 0x41\nCPU architecture: 8\nCPU variant\t: 0x3\nCPU part\t: 0xd0c\nCPU revision\t: 1\n";
        assert_eq!(arm_cpu_name(altra).as_deref(), Some("Neoverse-N1"));
        assert_eq!(arm_cpu_name(&core(0x41, 0xd40)).as_deref(), Some("Neoverse-V1"));
        assert_eq!(arm_cpu_name(&core(0x48, 0xd40)).as_deref(), Some("Cortex-A76"));
        let rk3588 = [core(0x41, 0xd05), core(0x41, 0xd05), core(0x41, 0xd0b), core(0x41, 0xd0b)].concat();
        assert_eq!(arm_cpu_name(&rk3588).as_deref(), Some("Cortex-A55/Cortex-A76"));
        assert_eq!(arm_cpu_name(&core(0xc0, 0xac5)).as_deref(), Some("Ampere"));
        assert_eq!(arm_cpu_name(&core(0x99, 0xd0c)), None);
        assert_eq!(arm_cpu_name("processor\t: 0\nmodel name\t: AMD EPYC 7763 64-Core Processor\n"), None);
    }

    fn sum(dev: &str, ifaces: &Ifaces) -> (u64, u64) {
        totals(
            &net_dev(dev).filter(|(n, ..)| ifaces.counts(Path::new("/nonexistent"), n)).collect::<Vec<_>>(),
        )
    }

    #[test]
    fn net_counts_a_wire_byte_once_however_many_devices_book_it() {
        let dev = "Inter-|   Receive\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n\
                   eth0: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n\
                     lo: 9999 1 0 0 0 0 0 0 9999 2 0 0 0 0 0 0\n\
              docker0: 5555 1 0 0 0 0 0 0 5555 2 0 0 0 0 0 0\n\
            veth9a1b2c: 5555 1 0 0 0 0 0 0 5555 2 0 0 0 0 0 0\n\
                  wg0: 300 1 0 0 0 0 0 0 400 2 0 0 0 0 0 0\n\
           tailscale0: 300 1 0 0 0 0 0 0 400 2 0 0 0 0 0 0\n\
                 tun0: 300 1 0 0 0 0 0 0 400 2 0 0 0 0 0 0\n\
                 tap0: 300 1 0 0 0 0 0 0 400 2 0 0 0 0 0 0\n\
            fwln100i0: 300 1 0 0 0 0 0 0 400 2 0 0 0 0 0 0\n\
             ifb4eth0: 1000 1 0 0 0 0 0 0 1000 2 0 0 0 0 0 0\n\
                bond0: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n\
                  br0: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n\
                vmbr0: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n\
             eth0.100: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n\
              vlan100: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n\
            pppoe-wan: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n";
        assert_eq!(sum(dev, &Ifaces::default()), (1000, 2000));
    }

    #[test]
    fn a_stacked_device_loses_its_bytes_but_keeps_its_address() {
        for name in ["bond0", "br0", "vmbr0", "eth0.100", "vlan100", "pppoe-wan"] {
            assert!(is_stacked(name), "{name}: the lower device already counted these bytes");
            assert!(!skip_iface(name), "{name} is where a host address lives");
        }
        for name in [
            "lo",
            "docker0",
            "veth9a1b2c",
            "br-6cd9538131d7",
            "virbr0",
            "wg0",
            "tun0",
            "tap0",
            "fwln100i0",
            "ifb4eth0",
            "gretap0",
            "erspan0",
            "lxc9f2c1e",
            "cilium_host",
        ] {
            assert!(skip_iface(name), "{name} is not this machine");
        }
        assert!(!skip_iface("eth0") && !is_stacked("eth0"));
    }

    #[test]
    fn the_kernel_tells_a_copy_whatever_the_interface_is_called() {
        let tmp = TempDir::new("sys");
        let sys = tmp.0.clone();
        for (name, ty, idx, extra) in [
            ("he-ipv6", 776, 10u32, &[][..]),
            ("nebula1", 65534, 11, &[]),
            ("gre1", 778, 12, &[]),
            ("vx100", 1, 13, &["DEVTYPE=vxlan"]),
            ("lan", 1, 14, &["lower_eth0"]),
            ("lxdbr0", 1, 15, &["DEVTYPE=bridge"]),
            ("uplink", 1, 16, &["DEVTYPE=bond"]),
            ("wan", 1, 17, &["device", "lower_eth0"]),
            ("wwan0", 65534, 18, &["device"]),
            ("venet0", 65535, 19, &[]),
            ("mv0", 1, 20, &[]),
            ("eth0", 1, 21, &["device"]),
            ("vnet0", 1, 22, &["brport"]),
            ("eno1", 1, 23, &["device", "brport"]),
            ("up1", 1, 24, &["master"]),
        ] {
            let dir = sys.join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("type"), format!("{ty}\n")).unwrap();
            fs::write(dir.join("ifindex"), format!("{idx}\n")).unwrap();
            for e in extra {
                match e.strip_prefix("DEVTYPE=") {
                    Some(_) => fs::write(dir.join("uevent"), format!("{e}\nINTERFACE={name}\n")).unwrap(),
                    None => fs::create_dir(dir.join(e)).unwrap(),
                }
            }
        }
        let mut cache = HashMap::new();
        for name in ["he-ipv6", "nebula1", "gre1", "vx100", "lan", "wan", "lxdbr0", "uplink", "vnet0"] {
            assert!(counted_elsewhere_cached(&sys, name, &mut cache), "{name}");
            assert!(counted_elsewhere_cached(&sys, name, &mut cache), "{name} (cached)");
        }
        for name in ["wwan0", "venet0", "mv0", "eth0", "eno1", "up1", "absent0"] {
            assert!(!counted_elsewhere_cached(&sys, name, &mut cache), "{name}");
        }
    }

    #[test]
    fn a_container_is_named_from_what_an_unprivileged_process_can_read() {
        let tmp = TempDir::new("root");
        let root = tmp.0.clone();
        let lxcfs = "lxcfs /proc/meminfo fuse.lxcfs rw,nosuid,nodev 0 0\n";
        let lxcfs_host = "lxcfs /var/lib/lxcfs fuse.lxcfs rw,nosuid,nodev 0 0\n";
        for (files, mounts, expected) in [
            (&["proc/vz"][..], "", Some("openvz")),
            (&["proc/vz", "proc/bc"], "", None),
            (&["run/systemd/container=lxc\n"], "", Some("lxc")),
            (&[".dockerenv"], "", Some("docker")),
            (&["run/.containerenv"], "", Some("podman")),
            (&[], lxcfs, Some("lxc")),
            (&[], lxcfs_host, None),
            (&[], "", None),
        ] {
            let _ = fs::remove_dir_all(&root);
            for file in files {
                let (path, content) = file.split_once('=').unwrap_or((file, ""));
                fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
                fs::write(root.join(path), content).unwrap();
            }
            assert_eq!(container(&root, mounts).as_deref(), expected, "{files:?} {mounts:?}");
        }
    }

    #[test]
    fn iface_names_what_is_counted_over_every_built_in_rule() {
        let dev = "header\nheader\n\
                   eth0: 50 1 0 0 0 0 0 0 1000 2 0 0 0 0 0 0\n\
                   eth1: 1008 1 0 0 0 0 0 0 60 2 0 0 0 0 0 0\n\
                 eth1.7: 500 1 0 0 0 0 0 0 30 2 0 0 0 0 0 0\n\
              pppoe-wan: 1000 1 0 0 0 0 0 0 52 2 0 0 0 0 0 0\n\
                  vmbr0: 7 1 0 0 0 0 0 0 9 2 0 0 0 0 0 0\n";
        let with = |spec: &str| sum(dev, &Ifaces::parse(spec).unwrap());
        assert_eq!(with(""), (1058, 1060));
        assert_eq!(with("pppoe-wan"), (1000, 52));
        assert_eq!(with("vmbr0"), (7, 9));
        assert_eq!(with("eth1.7"), (500, 30));
        assert_eq!(with("-eth0"), (1008, 60));
        assert_eq!(with("eth0,eth1,-eth0"), (1008, 60));
        assert_eq!(with("eth9"), (0, 0));

        for bad in ["eth0 eth1", "-", "eth0,-", "--eth0"] {
            assert!(Ifaces::parse(bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn the_report_names_the_filter_in_force() {
        let ifaces = Ifaces::parse(" wan , -eth0 , lan ,").unwrap();
        assert_eq!(Collector::new(ifaces).collect().iface, "wan,-eth0,lan");
    }

    #[test]
    fn the_epoch_changes_whenever_the_summed_set_does() {
        let e = |names: &[&str]| epoch("boot", names.iter().copied());
        assert!(e(&["eth0"]).starts_with("boot/"));
        assert_ne!(e(&["eth0"]), e(&["eth0", "lxdbr0"]));
        assert_ne!(e(&["eth0"]), e(&["eth1"]));
        assert_ne!(e(&["eth0"]), e(&[]));
        assert_eq!(e(&["eth1", "eth0"]), e(&["eth0", "eth1"]));
    }

    #[test]
    fn the_reported_address_is_the_public_one_whatever_the_kernel_lists_first() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let picked = |held: &[&str], transient: &[Ipv6Addr]| {
            let held: Vec<IpAddr> = held.iter().map(|s| ip(s)).collect();
            pick(&held, transient)
        };
        let pair = |v4: &str, v6: &str| (v4.to_owned(), v6.to_owned());

        assert_eq!(
            picked(&["10.10.1.5", "fd42:43af:6613:5936::1", "2401:b60:1c::5"], &[]),
            pair("10.10.1.5", "2401:b60:1c::5")
        );
        assert_eq!(
            picked(&["198.18.0.1", "100.64.0.9", "192.168.1.5", "203.0.113.7"], &[]),
            pair("203.0.113.7", "")
        );
        assert_eq!(picked(&["192.168.1.5", "172.19.0.1"], &[]), pair("192.168.1.5", ""));

        let inet6 = "24098a1e3b4179f0a1b2c3d4e5f60718 02 40 00 01     eth0\n\
                     24098a1e3b4179f00211223344556677 02 40 00 00     eth0\n\
                     24098a1e3b4100000211223344556677 02 40 00 20     eth0\n\
                     fe80000000000000021122fffe334455 02 40 20 80     eth0\n";
        let transient = transient_v6(inet6);
        let v6 = |s: &str| s.parse::<Ipv6Addr>().unwrap();
        assert_eq!(
            transient,
            [v6("2409:8a1e:3b41:79f0:a1b2:c3d4:e5f6:718"), v6("2409:8a1e:3b41::211:2233:4455:6677")]
        );
        let slaac = [
            "2409:8a1e:3b41:79f0:a1b2:c3d4:e5f6:718",
            "2409:8a1e:3b41::211:2233:4455:6677",
            "2409:8a1e:3b41:79f0:211:2233:4455:6677",
        ];
        assert_eq!(picked(&slaac, &transient), pair("", "2409:8a1e:3b41:79f0:211:2233:4455:6677"));
        assert_eq!(picked(&slaac[..1], &transient), pair("", slaac[0]));
    }

    #[test]
    fn only_an_up_interfaces_own_routable_address_is_reported() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(reportable("eth0", ip("10.0.0.2"), true));
        assert!(reportable("eth0", ip("2001:db8::2"), true));
        assert!(!reportable("lo", ip("127.0.0.1"), true));
        assert!(!reportable("lo", ip("::1"), true));
        assert!(!reportable("eth0", ip("fe80::5054:ff:fe12:3456"), true));
        assert!(!reportable("eth0", ip("169.254.10.1"), true));
        assert!(!reportable("eth1", ip("203.0.113.9"), false));
    }

    #[test]
    fn a_wireguard_link_lends_only_a_public_v6() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(lends_address("wg0", ip("2001:db8::2")));
        assert!(!lends_address("wg0", ip("203.0.113.9")));
        assert!(!lends_address("wg0", ip("10.0.0.2")));
        assert!(!lends_address("wg0", ip("fd00::2")));
        assert!(!lends_address("docker0", ip("2001:db8::1")));
        assert!(!lends_address("tailscale0", ip("2001:db8::2")));
        for name in ["wgcf", "warp", "CloudflareWARP"] {
            assert!(!lends_address(name, ip("2606:4700:110:8a36::1")), "WARP under {name}");
        }
        assert!(lends_address("warp", ip("2001:db8::3")));

        let held: Vec<IpAddr> = [("eth0", "10.0.0.2"), ("wg0", "10.9.0.2"), ("wg0", "2001:db8::2")]
            .into_iter()
            .filter(|(n, a)| lends_address(n, ip(a)))
            .map(|(_, a)| ip(a))
            .collect();
        assert_eq!(pick(&held, &[]), ("10.0.0.2".to_owned(), "2001:db8::2".to_owned()));
    }

    #[test]
    fn only_globally_routable_addresses_count_as_public() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        for s in [
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "100.127.255.1",
            "127.0.0.1",
            "169.254.1.1",
            "0.0.0.1",
            "192.0.0.4",
            "198.18.0.1",
            "198.19.255.1",
            "224.0.0.1",
            "fd42::1",
            "fc00::1",
            "fe80::1",
            "::1",
        ] {
            assert!(!is_public(ip(s)), "{s}");
        }
        for s in
            ["1.1.1.1", "100.128.0.1", "198.20.0.1", "192.0.1.1", "223.5.5.5", "2401:b60:1c::5", "3fff::1"]
        {
            assert!(is_public(ip(s)), "{s}");
        }
    }

    #[test]
    fn net_rate_counts_each_interface_against_its_own_last_reading() {
        let mut c = Collector::default();
        let t0 = Instant::now();
        let at = |secs| t0 + std::time::Duration::from_secs(secs);
        assert_eq!(c.net_rate(&[("eth0", 1000, 2000)], t0), (0, 0));
        assert_eq!(c.net_rate(&[("eth0", 1200, 2400)], at(2)), (100, 200));
        assert_eq!(c.net_rate(&[("eth0", 50, 60)], at(4)), (0, 0));
        assert_eq!(c.net_rate(&[("eth0", 250, 460), ("eth1", 9_000_000, 9_000_000)], at(6)), (100, 200));
        assert_eq!(c.net_rate(&[("eth0", 450, 860), ("eth1", 9_000_200, 9_000_400)], at(8)), (200, 400));
        // Removed interface is pruned in-place without disturbing survivors.
        assert_eq!(c.net_rate(&[("eth0", 650, 1260)], at(10)), (100, 200));
        assert_eq!(c.prev_net.len(), 1);
    }

    #[test]
    fn mounts_drop_pseudo_filesystems_and_duplicate_devices() {
        let mounts = parse_mounts(
            "/dev/vda1 / ext4 rw 0 0\n\
             proc /proc proc rw 0 0\n\
             tmpfs /run tmpfs rw 0 0\n\
             /dev/loop0 /snap/core24/1 squashfs ro 0 0\n\
             none /mnt/scratch ext4 rw 0 0\n\
             /dev/vda1 /var/lib/bind ext4 rw 0 0\n\
             overlay /var/lib/docker/overlay2/x/merged overlay rw 0 0\n\
             /home/.ecryptfs/u/.Private /home/u ecryptfs rw 0 0\n\
             /dev/vdb1 /data xfs rw 0 0\n\
             /mnt/disk1:/mnt/disk2 /pool fuse.mergerfs rw 0 0\n\
             //nas/backup /mnt/nas cifs rw 0 0\n\
             tank/set1 /tank zfs rw 0 0\n\
             tank/set2 /tank/sub zfs rw 0 0\n\
             tank@daily /tank/.zfs/snapshot/daily zfs ro 0 0\n\
             tank/set2@daily /tank/sub/.zfs/snapshot/daily zfs ro 0 0\n",
        );
        assert_eq!(mounts, vec!["/", "/data", "/tank"]);
    }

    #[test]
    fn a_shadowed_filesystem_is_not_counted_as_the_one_mounted_over_it() {
        let table = "/dev/vda1 / ext4 rw 0 0\n\
                     /dev/vdb1 /home ext4 rw 0 0\n\
                     tmpfs /home tmpfs ro,size=409600k 0 0\n";
        assert_eq!(parse_mounts(table), vec!["/"]);
        assert_eq!(shadowed_mounts(table), vec!["/home"]);
        assert!(shadowed_mounts("/dev/vda1 / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n").is_empty());
        let host = "/dev/vda1 / ext4 rw 0 0\n/dev/vdb1 /home ext4 rw 0 0\n/dev/vdc1 /home/data ext4 rw 0 0\n\
                    /dev/vdd1 /root/backup ext4 rw 0 0\n/dev/vdd1 /srv ext4 rw 0 0\n";
        let own = "/dev/vda1 / ext4 rw 0 0\n/dev/vdb1 /home ext4 rw 0 0\ntmpfs /home tmpfs ro 0 0\n\
                   tmpfs /root tmpfs ro 0 0\n/dev/vdd1 /srv ext4 rw 0 0\n";
        assert_eq!(hidden_mounts(host, own), ["/home", "/home/data"]);
        assert!(hidden_mounts(host, host).is_empty());
    }

    #[test]
    fn an_overlay_root_counts_only_when_nothing_else_does() {
        for root in ["overlay / overlay rw 0 0", "fuse-overlayfs / fuse.fuse-overlayfs rw 0 0"] {
            let podman = format!("{root}\ntmpfs /etc/hosts tmpfs rw 0 0\n");
            assert_eq!(parse_mounts(&podman), ["/"], "{root}");
        }
        assert_eq!(
            parse_mounts("overlay / overlay rw 0 0\n/dev/sda1 /etc/hosts ext4 rw 0 0\n"),
            ["/etc/hosts"]
        );
        assert!(parse_mounts("tmpfs / tmpfs rw 0 0\noverlay /var/lib/x/merged overlay rw 0 0\n").is_empty());
    }

    #[test]
    fn real_host_collection_is_sane() {
        let mut c = Collector::default();
        let f = c.facts();
        assert!(!f.hostname.is_empty() && f.cpu_cores >= 1 && c.capacities()[0].1 > 0);
        assert!(c.facts() == f, "facts collected twice on an idle host differ");
        assert!(f.ipv4.is_empty() || f.ipv4.parse::<std::net::Ipv4Addr>().is_ok());
        assert!(f.ipv6.is_empty() || f.ipv6.parse::<std::net::Ipv6Addr>().is_ok());
        assert!(!f.ipv4.is_empty() || !f.ipv6.is_empty(), "a reachable host has at least one address");
        assert!(!f.ipv4.starts_with("172.17."), "a virtual bridge is not this machine's address");
        let m = c.collect();
        assert!(!m.boot_id.is_empty(), "boot_id drives reboot detection");
        assert!(!c.counted_ifaces().is_empty(), "a reachable host counts at least one interface");
        assert!(m.mem_used > 0 && m.mem_used < m.mem_total);
        assert!(m.disk_used <= m.disk_total && m.disk_total > 0);
        assert!((0.0..=100.0).contains(&m.cpu));
        assert!(m.uptime > 0 && m.procs > 1, "uptime {} s, {} processes", m.uptime, m.procs);
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        std::thread::scope(|s| {
            for _ in 0..cores {
                s.spawn(|| {
                    let spin = std::time::Instant::now();
                    while spin.elapsed() < std::time::Duration::from_millis(300) {
                        std::hint::black_box(0u64);
                    }
                });
            }
        });
        let busy = c.collect().cpu;
        assert!(busy > 50.0, "{busy}% with every core busy");
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod crosscheck {
    use super::*;

    #[test]
    fn memory_and_disk_agree_with_free_and_df_on_this_machine() {
        let mut c = Collector::default();
        let m = c.collect();
        let gib = |b: u64| b as f64 / 1024.0 / 1024.0 / 1024.0;
        println!("mem  used={:.2}G total={:.2}G", gib(m.mem_used), gib(m.mem_total));
        println!("disk used={:.2}G total={:.2}G", gib(m.disk_used), gib(m.disk_total));
        println!("swap used={:.2}G total={:.2}G", gib(m.swap_used), gib(m.swap_total));
        println!("net  rx_total={} tx_total={}", m.net_rx_total, m.net_tx_total);

        const TOLERANCE: u64 = 64 * 1024 * 1024;
        let close = |ours: u64, theirs: u64, what: &str| {
            let drift = ours.abs_diff(theirs);
            assert!(drift < TOLERANCE, "{what}: ours={ours} theirs={theirs} drift={drift}");
        };

        let free = tool("free", &["-b"]);
        let mut row = free.lines().nth(1).expect("free prints a Mem: row").split_whitespace().skip(1);
        let parse = |v: Option<&str>| v.expect("free column").parse::<u64>().expect("a byte count");
        assert_eq!(m.mem_total, parse(row.next()), "MemTotal is not free's total");
        close(m.mem_used, parse(row.next()), "memory");

        const SWAP_TOLERANCE: u64 = 1024 * 1024;
        let mut row = free.lines().nth(2).expect("free prints a Swap: row").split_whitespace().skip(1);
        assert_eq!(m.swap_total, parse(row.next()), "SwapTotal is not free's swap total");
        let theirs = parse(row.next());
        let drift = m.swap_used.abs_diff(theirs);
        assert!(drift < SWAP_TOLERANCE, "swap: ours={} theirs={theirs} drift={drift}", m.swap_used);

        let (disk_total, disk_used) = disk_usage(&["/".to_owned()]);
        let df = tool("df", &["-B1", "--output=size,used", "/"]);
        let mut row = df.lines().nth(1).expect("df prints a data row").split_whitespace();
        let parse = |v: Option<&str>| v.expect("df column").parse::<u64>().expect("a byte count");
        assert_eq!(disk_total, parse(row.next()), "f_blocks is not df's size");
        close(disk_used, parse(row.next()), "disk");
    }

    #[test]
    fn virtualization_agrees_with_systemd_detect_virt() {
        let out = std::process::Command::new("systemd-detect-virt")
            .output()
            .unwrap_or_else(|e| panic!("systemd-detect-virt(1) is what this is checked against: {e}"));
        let theirs = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        let theirs = match theirs.as_str() {
            "microsoft" => "hyper-v",
            "oracle" => "virtualbox",
            "amazon" | "google" => "kvm",
            other => other,
        };
        println!("virt {}", virtualization());
        assert_eq!(virtualization(), theirs);
    }

    fn tool(program: &str, args: &[&str]) -> String {
        let out = std::process::Command::new(program)
            .args(args)
            .env("LC_ALL", "C")
            .output()
            .unwrap_or_else(|e| panic!("{program}(1) is what these numbers are checked against: {e}"));
        assert!(out.status.success(), "{program} exited with {}", out.status);
        String::from_utf8_lossy(&out.stdout).into_owned()
    }
}
