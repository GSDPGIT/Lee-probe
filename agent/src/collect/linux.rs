//! Zero-allocation Linux metric collection, read directly from `/proc`, `/sys`,
//! and `statvfs`, plus cached container/GPU/S.M.A.R.T. extensions (`linux_ext`).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::time::Instant;

use super::linux_ext::ExtCollector;
use super::{
    epoch, is_public, lends_address, pick, skip_iface, totals, DiskMount, Facts, Ifaces, Metrics,
    NetRateTracker, MAX_DISK_MOUNTS, MIN_DISK_MOUNT_BYTES,
};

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

/// Reusable read buffer capacity for `/proc` text files.
const READ_BUF_CAP: usize = 8192;

impl Ifaces {
    fn counts(&self, sys: &Path, name: &str) -> bool {
        if let Some(explicit) = self.matches_explicit(name) {
            return explicit;
        }
        !skip_iface(name) && !is_stacked(name) && !counted_elsewhere(sys, name)
    }

    fn counts_cached(&self, sys: &Path, name: &str, cache: &mut HashMap<String, (u32, bool)>) -> bool {
        if let Some(explicit) = self.matches_explicit(name) {
            return explicit;
        }
        if skip_iface(name) || is_stacked(name) {
            return false;
        }
        !counted_elsewhere_cached(sys, name, cache)
    }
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
    net_tracker: NetRateTracker,
    iface_cache: HashMap<String, (u32, bool)>,
    prev_disk_at: Option<Instant>,
    disk_gen: u64,
    prev_disk: HashMap<String, (u64, u64, u64)>,
    block_cache: HashMap<String, bool>,
    ext: ExtCollector,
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
        let virt = describe_virtualization(cont, &kernel);
        let (cpu_name, host_cores) = cpuinfo(&mut buf);
        let mut cpu_cores = host_cores;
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
            net_tracker: NetRateTracker::default(),
            iface_cache: HashMap::new(),
            prev_disk_at: None,
            disk_gen: 0,
            prev_disk: HashMap::new(),
            block_cache: HashMap::new(),
            ext: ExtCollector::new(host_cores),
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
            let dev_buf = std::mem::take(&mut self.buf);
            let sys_net = Path::new(SYS_NET);
            let counted: Vec<(&str, u64, u64)> = net_dev(&dev_buf)
                .filter(|(name, ..)| self.ifaces.counts_cached(sys_net, name, &mut self.iface_cache))
                .collect();
            let (rx_t, tx_t) = totals(&counted);
            let bid = epoch(&self.raw_boot_id, counted.iter().map(|(name, ..)| *name));
            let (r, t) = self.net_tracker.update(&counted, now);
            self.buf = dev_buf;
            (bid, rx_t, tx_t, r, t)
        } else {
            let bid = epoch(&self.raw_boot_id, std::iter::empty());
            (bid, 0, 0, 0, 0)
        };

        let (tcp, udp) = read_sockstat_counts().unwrap_or_else(fallback_proc_net_counts);
        let uptime_secs = uptime();
        let load = loadavg();
        let (cpu, cpu_iowait, cpu_steal) = self.cpu_metrics();
        let temp = read_temp_sensors(&self.temp_tier1, &self.temp_tier2);
        let (containers_running, containers_total, containers, gpus, smart) = self.ext.sample(now);
        let oom_kills = if read_into("/proc/vmstat", &mut self.buf) {
            parse_vmstat_oom_kill(&self.buf)
        } else {
            None
        };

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
            containers_running,
            containers_total,
            containers,
            gpus,
            smart,
            oom_kills,
            routes: Vec::new(),
            services: Vec::new(),
            unlocks: Vec::new(),
            pve: None,
            ssh_failed: None,
            ssh_status: None,
            ups: None,
            zfs: Vec::new(),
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

pub(super) fn read_into(path: impl AsRef<Path>, buf: &mut String) -> bool {
    buf.clear();
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    file.read_to_string(buf).is_ok()
}

pub(super) fn read_small_str(path: impl AsRef<Path>, buf: &mut [u8]) -> Option<&str> {
    let mut file = fs::File::open(path).ok()?;
    let n = file.read(buf).ok()?;
    std::str::from_utf8(&buf[..n]).ok()
}

pub(super) fn read_trim(path: impl AsRef<Path>) -> Option<String> {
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
    let reclaimable = super::hw_parsers::parse_cgroup_mem_stat(mem_stat_text);
    let used = current.saturating_sub(reclaimable).min(limit);
    let cached = reclaimable.min(limit.saturating_sub(used));
    (limit, used, cached)
}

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

fn virtual_addr_iface(sys: &Path, name: &str, ip: IpAddr) -> bool {
    let dev = sys.join(name);
    if !dev.exists() {
        return false;
    }
    if dev.join("tun_flags").exists() {
        return true;
    }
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

fn net_dev(text: &str) -> impl Iterator<Item = (&str, u64, u64)> {
    text.lines().skip(2).filter_map(|line| {
        let (name, rest) = line.split_once(':')?;
        let mut f = rest.split_ascii_whitespace().map(|v| v.parse::<u64>().ok());
        let rx = f.next()??;
        let tx = f.nth(7)??;
        Some((name.trim(), rx, tx))
    })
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

pub(super) fn parse_vmstat_oom_kill(vmstat_text: &str) -> Option<u64> {
    for line in vmstat_text.lines() {
        if let Some(rest) = line.strip_prefix("oom_kill ") {
            if let Ok(val) = rest.trim().parse::<u64>() {
                return Some(val);
            }
        }
    }
    None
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

fn find_sockstat_key(text: &str, prefix: &str, key: &str) -> Option<u32> {
    text.lines().find_map(|line| {
        let mut fields = line.strip_prefix(prefix)?.split_ascii_whitespace();
        while let Some(word) = fields.next() {
            if word == key {
                return fields.next()?.parse::<u32>().ok();
            }
        }
        None
    })
}

/// Pure O(1) parser for `/proc/net/sockstat` (`v4`) + optional `/proc/net/sockstat6` (`v6`).
/// Sums `TCP: inuse` + `TCP6: inuse` -> `tcp`, and `UDP: inuse` + `UDPLITE: inuse` +
/// `UDP6: inuse` + `UDPLITE6: inuse` -> `udp`. Returns `None` if `v4` lacks a valid `TCP: inuse`.
pub(super) fn parse_sockstat(v4: &str, v6: Option<&str>) -> Option<(u32, u32)> {
    let tcp4 = find_sockstat_key(v4, "TCP:", "inuse")?;
    let udp4 = find_sockstat_key(v4, "UDP:", "inuse")
        .unwrap_or(0)
        .saturating_add(find_sockstat_key(v4, "UDPLITE:", "inuse").unwrap_or(0));

    let (tcp6, udp6) = match v6 {
        Some(v6_text) => {
            let t6 = find_sockstat_key(v6_text, "TCP6:", "inuse").unwrap_or(0);
            let u6 = find_sockstat_key(v6_text, "UDP6:", "inuse")
                .unwrap_or(0)
                .saturating_add(find_sockstat_key(v6_text, "UDPLITE6:", "inuse").unwrap_or(0));
            (t6, u6)
        }
        None => (0, 0),
    };

    Some((tcp4.saturating_add(tcp6), udp4.saturating_add(udp6)))
}

/// Reads `/proc/net/sockstat` and optional `/proc/net/sockstat6` onto stack buffers in O(1).
pub(super) fn read_sockstat_counts() -> Option<(u32, u32)> {
    let mut buf4 = [0u8; 1024];
    let mut buf6 = [0u8; 1024];
    let v4 = read_small_str("/proc/net/sockstat", &mut buf4)?;
    let v6 = read_small_str("/proc/net/sockstat6", &mut buf6);
    parse_sockstat(v4, v6)
}

// Only the slot and TCP state determine the count. Keep a short prefix of
// each row and never grow the collector buffer to the size of a socket table.
fn count_proc_net_table(mut reader: impl Read, exclude_time_wait: bool) -> std::io::Result<u32> {
    let mut chunk = [0u8; READ_BUF_CAP];
    let mut prefix = [0u8; 128];
    let mut prefix_len = 0;
    let mut header = true;
    let mut count = 0u32;
    let count_row = |count: &mut u32, bytes: &[u8]| {
        let mut fields = bytes.split(u8::is_ascii_whitespace).filter(|field| !field.is_empty());
        if fields.next().is_some() && (!exclude_time_wait || fields.nth(2) != Some(b"06")) {
            *count = count.saturating_add(1);
        }
    };
    loop {
        let size = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(size) => size,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        for part in chunk[..size].split_inclusive(|byte| *byte == b'\n') {
            if !header {
                let copy = part.len().min(prefix.len() - prefix_len);
                prefix[prefix_len..prefix_len + copy].copy_from_slice(&part[..copy]);
                prefix_len += copy;
            }
            if part.ends_with(b"\n") {
                if !header {
                    count_row(&mut count, &prefix[..prefix_len]);
                }
                prefix_len = 0;
                header = false;
            }
        }
    }
    if !header && prefix_len != 0 {
        count_row(&mut count, &prefix[..prefix_len]);
    }
    Ok(count)
}

fn fallback_proc_net_counts() -> (u32, u32) {
    let count = |paths: &[&str], exclude_time_wait| {
        paths.iter().fold(0u32, |sum, path| {
            let sockets = fs::File::open(path)
                .and_then(|file| count_proc_net_table(file, exclude_time_wait))
                .unwrap_or(0);
            sum.saturating_add(sockets)
        })
    };
    (
        count(&["/proc/net/tcp", "/proc/net/tcp6"], true),
        count(&["/proc/net/udp", "/proc/net/udp6", "/proc/net/udplite", "/proc/net/udplite6"], false),
    )
}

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
    let kernel = read_trim("/proc/sys/kernel/osrelease").unwrap_or_default();
    describe_virtualization(container(Path::new("/"), &mounts), &kernel)
}

fn describe_virtualization(container: Option<String>, kernel: &str) -> String {
    container.or_else(|| {
        let kernel = kernel.to_ascii_lowercase();
        if kernel.ends_with("-microsoft") || kernel.contains("microsoft-standard") || kernel.contains("wsl") {
            Some("wsl".into())
        } else {
            hypervisor().map(Into::into)
        }
    }).unwrap_or_else(|| "none".into())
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
    use crate::collect::round2;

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
        assert_eq!(used, (7 * 1024 + 512) * 1024 * 1024);
        assert_eq!(cached, 17 * 1024 * 1024 * 1024);
        assert!(used + cached <= total);
    }

    #[test]
    fn cgroup_v2_limits_override_host_memory_and_cpu_cores() {
        let host = (64 * 1024 * 1024 * 1024, 16 * 1024 * 1024 * 1024, 8 * 1024 * 1024 * 1024);
        assert_eq!(apply_cgroup_mem(host, "max\n", "1048576\n", ""), host);
        assert_eq!(apply_cgroup_mem(host, "9223372036854771712\n", "1048576\n", ""), host);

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
        for whole in ["sda", "nvme0n1"] {
            fs::create_dir_all(sys_block.join(whole).join("device")).unwrap();
        }
        for part in ["sda1", "nvme0n1p1"] {
            let d = sys_block.join(part);
            fs::create_dir_all(d.join("device")).unwrap();
            fs::write(d.join("partition"), "1\n").unwrap();
        }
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

        let z0 = thermal.join("thermal_zone0");
        fs::create_dir_all(&z0).unwrap();
        fs::write(z0.join("type"), "acpitz\n").unwrap();
        fs::write(z0.join("temp"), "35000\n").unwrap();

        let z1 = thermal.join("thermal_zone1");
        fs::create_dir_all(&z1).unwrap();
        fs::write(z1.join("type"), "x86_pkg_temp\n").unwrap();
        fs::write(z1.join("temp"), "250000\n").unwrap();

        let (t1, t2) = discover_temp_sensors(&thermal, &hwmon);
        assert_eq!(read_temp_sensors(&t1, &t2).map(round2), Some(35.0));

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
            "/tank" => Some(FsStat { total: 850 * gib, used: 50 * gib, avail: 800 * gib, fsid: 10 }),
            "/tank/vms" => Some(FsStat { total: 950 * gib, used: 150 * gib, avail: 800 * gib, fsid: 11 }),
            _ => None,
        });

        assert_eq!(total, 32 * mib + (40 + 500 + 1000) * gib);
        assert_eq!(used, 8 * mib + (10 + 200 + 200) * gib);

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

        fs::create_dir_all(sys.join("eth_proxy")).unwrap();
        fs::write(sys.join("eth_proxy").join("tun_flags"), "0x1001\n").unwrap();
        assert!(!reportable_in(&sys, "eth_proxy", ip("203.0.113.8"), true));

        for name in ["Meta", "meta", "utun", "utun0", "mihomo"] {
            assert!(!reportable(name, ip("198.19.0.1"), true), "{name}");
            assert!(!reportable(name, ip("203.0.113.9"), true), "{name}");
        }

        fs::create_dir_all(sys.join("mybr").join("brif").join("veth123")).unwrap();
        fs::create_dir_all(sys.join("veth123")).unwrap();
        assert!(!reportable_in(&sys, "mybr", ip("10.20.30.1"), true));

        fs::create_dir_all(sys.join("vmbr0").join("brif").join("eno1")).unwrap();
        fs::create_dir_all(sys.join("eno1").join("device")).unwrap();
        assert!(reportable_in(&sys, "vmbr0", ip("203.0.113.10"), true));
    }

    #[test]
    fn socket_counts_come_from_sockstat_not_the_connection_table() {
        let v4 = "sockets: used 226\n\
                  TCP: inuse 78 orphan 1 tw 7 alloc 85 mem 119\n\
                  UDP: inuse 2 mem 150\n\
                  UDPLITE: inuse 3\n\
                  RAW: inuse 0\n";
        let v6 = "TCP6: inuse 5\nUDP6: inuse 4\nUDPLITE6: inuse 1\nRAW6: inuse 0\n";
        assert_eq!(parse_sockstat(v4, Some(v6)), Some((83, 10)));
        assert_eq!(parse_sockstat(v4, None), Some((78, 5)));
        assert_eq!(parse_sockstat(v4, Some("")), Some((78, 5)));
        assert_eq!(parse_sockstat("", Some(v6)), None);
        assert_eq!(parse_sockstat("garbage without tcp line\n", None), None);

        // Legacy `/proc/net/{tcp,udp}` fallback skips header and TIME_WAIT (`06`) sockets.
        let tcp_table = "  sl  local_address rem_address   st tx_queue rx_queue\n\
                           0: 0100007F:1F90 00000000:0000 0A 00000000:00000000\n\
                           1: 0100007F:1F90 0100007F:C350 01 00000000:00000000\n\
                           2: 0100007F:1F90 0100007F:C351 06 00000000:00000000\n";
        assert_eq!(count_proc_net_table(tcp_table.as_bytes(), true).unwrap(), 2);
        assert_eq!(count_proc_net_table(tcp_table.as_bytes(), false).unwrap(), 3);
    }

    #[test]
    fn the_socket_table_fallback_reads_rows_across_chunks_without_retaining_the_table() {
        let header = b" sl local_address rem_address st\n";
        let waiting = b" 00: 00000000:0000 00000000:0000 06 ";
        let long_tail = vec![b'x'; READ_BUF_CAP * 3];
        let active = b"\n 01: 00000000:0000 00000000:0000 01";
        let table = std::io::Cursor::new(header).chain(waiting.as_slice()).chain(long_tail.as_slice());
        assert_eq!(count_proc_net_table(table.chain(active.as_slice()), true).unwrap(), 1);
        let table = std::io::Cursor::new(header).chain(waiting.as_slice()).chain(long_tail.as_slice());
        assert_eq!(count_proc_net_table(table.chain(active.as_slice()), false).unwrap(), 2);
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
    fn wsl_is_distinguished_from_the_hypervisor_beneath_it() {
        assert_eq!(describe_virtualization(None, "6.6.87.2-microsoft-standard-WSL2"), "wsl");
        assert_eq!(describe_virtualization(None, "4.4.0-19041-Microsoft"), "wsl");
        assert_eq!(
            describe_virtualization(Some("docker".into()), "6.6.87.2-microsoft-standard-WSL2"),
            "docker"
        );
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
