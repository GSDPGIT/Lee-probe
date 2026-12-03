//! Cross-platform host metric collection (Linux, Windows, macOS, FreeBSD)
//! with zero heavy runtime dependencies and strict v3.0 schema compliance.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::time::Instant;

use serde::Serialize;

/// Interfaces that carry neither this machine's traffic nor its identity:
/// loopback, container and VM networks, and tunnels/proxies whose bytes reach
/// the wire a second time inside their carrier.
pub(super) const SKIP_IFACES: &[&str] = &[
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

/// Minimum filesystem size to appear in per-mount `disks` breakdown (64 MiB).
pub(super) const MIN_DISK_MOUNT_BYTES: u64 = 64 * 1024 * 1024;

/// Maximum number of per-mount entries carried in a report.
pub(super) const MAX_DISK_MOUNTS: usize = 16;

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

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct ContainerInfo {
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    #[serde(serialize_with = "f64_hundredths")]
    pub cpu: f64,
    pub mem: u64,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct GpuInfo {
    pub name: String,
    #[serde(serialize_with = "f64_hundredths")]
    pub util: f64,
    pub mem_used: u64,
    pub mem_total: u64,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "opt_f64_hundredths")]
    pub temp: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "opt_f64_hundredths")]
    pub power_w: Option<f64>,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct SmartInfo {
    pub device: String,
    pub model: String,
    pub health: String,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "opt_f64_hundredths")]
    pub temp: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wear_pct: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub power_hours: Option<u64>,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct RouteInfo {
    pub carrier: String,
    pub detail: String,
    pub line: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u32>,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct ServiceStatus {
    pub detail: String,
    pub kind: String,
    pub name: String,
    pub ok: bool,
    pub target: String,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct UnlockInfo {
    pub region: String,
    pub service: String,
    pub status: String,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct PveInfo {
    pub lxc_running: u32,
    pub lxc_total: u32,
    pub qemu_running: u32,
    pub qemu_total: u32,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct UpsInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub charge_pct: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load_pct: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub power_w: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_secs: Option<u64>,
    pub status: String,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct ZfsPool {
    pub alloc: u64,
    pub health: String,
    pub name: String,
    pub size: u64,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub containers_running: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub containers_total: Option<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub containers: Vec<ContainerInfo>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub gpus: Vec<GpuInfo>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub smart: Vec<SmartInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oom_kills: Option<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub routes: Vec<RouteInfo>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub services: Vec<ServiceStatus>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unlocks: Vec<UnlockInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pve: Option<PveInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_failed: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ups: Option<UpsInfo>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub zfs: Vec<ZfsPool>,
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

fn f64_hundredths<S: serde::Serializer>(value: &f64, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_f64(round2_f64(*value))
}

fn opt_f64_hundredths<S: serde::Serializer>(value: &Option<f64>, s: S) -> Result<S::Ok, S::Error> {
    match value {
        Some(v) => s.serialize_f64(round2_f64(*v)),
        None => s.serialize_none(),
    }
}

pub fn round2(value: f32) -> f64 {
    round2_f64(f64::from(value))
}

pub fn round2_f64(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    (value * 100.0).round() / 100.0
}

/// The traffic filter set by `--iface`: full interface names separated by
/// commas.
#[derive(Default)]
pub struct Ifaces {
    pub(super) spec: String,
    pub(super) only: Vec<String>,
    pub(super) skip: Vec<String>,
}

fn valid_iface_name(name: &str, allow_spaces: bool) -> bool {
    if name.is_empty() || name.starts_with('-') || name.chars().any(char::is_control) {
        return false;
    }
    allow_spaces || !name.contains(char::is_whitespace)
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
            if !valid_iface_name(name, cfg!(windows)) {
                return Err(format!(
                    "--iface: {entry:?} is not an interface name; give full names separated by commas"
                ));
            }
            list.push(name.to_owned());
        }
        Ok(ifaces)
    }

    /// Evaluates explicit `-name` exclusions and `only` allowlists; returns `None`
    /// when default OS-specific physical-link heuristics should decide.
    pub(super) fn matches_explicit(&self, name: &str) -> Option<bool> {
        if self.skip.iter().any(|n| n == name) {
            return Some(false);
        }
        if !self.only.is_empty() {
            return Some(self.only.iter().any(|n| n == name));
        }
        None
    }
}

/// Computes `boot_id/<fnv1a64>` without allocating an intermediate joined String.
pub(super) fn epoch<'a>(boot_id: &str, names: impl Iterator<Item = &'a str>) -> String {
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

pub(super) fn totals(counted: &[(&str, u64, u64)]) -> (u64, u64) {
    counted.iter().fold((0, 0), |(rx, tx), (_, r, t)| (rx.saturating_add(*r), tx.saturating_add(*t)))
}

pub(super) fn skip_iface(name: &str) -> bool {
    name.eq_ignore_ascii_case("meta") || SKIP_IFACES.iter().any(|p| name.starts_with(p))
}

pub(super) fn lends_address(name: &str, ip: IpAddr) -> bool {
    match ip {
        IpAddr::V6(v6) if v6.segments()[..2] == [0x2606, 0x4700] => false,
        _ => !skip_iface(name) || (name.starts_with("wg") && ip.is_ipv6() && is_public(ip)),
    }
}

pub(super) fn pick(held: &[IpAddr], transient: &[Ipv6Addr]) -> (String, String) {
    let best = |v6: bool| {
        held.iter()
            .filter(|ip| ip.is_ipv6() == v6)
            .min_by_key(|ip| (!is_public(**ip), matches!(ip, IpAddr::V6(a) if transient.contains(a))))
            .map_or_else(String::new, ToString::to_string)
    };
    (best(false), best(true))
}

pub fn is_public(ip: IpAddr) -> bool {
    net_policy::is_public(ip)
}

/// Shared per-interface byte-counter delta estimator used across all OS backends.
#[derive(Default)]
pub(super) struct NetRateTracker {
    prev_at: Option<Instant>,
    generation: u64,
    prev: HashMap<String, (u64, u64, u64)>,
}

impl NetRateTracker {
    pub(super) fn update(&mut self, counted: &[(&str, u64, u64)], now: Instant) -> (u64, u64) {
        let rate = match self.prev_at {
            Some(t) => {
                let secs = now.saturating_duration_since(t).as_secs_f64();
                let (rx, tx) = counted
                    .iter()
                    .filter_map(|(name, rx, tx)| {
                        let &(prx, ptx, _) = self.prev.get(*name)?;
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
        self.prev_at = Some(now);
        self.generation = self.generation.wrapping_add(1);
        let g = self.generation;
        for &(name, rx, tx) in counted {
            if let Some(slot) = self.prev.get_mut(name) {
                *slot = (rx, tx, g);
            } else {
                self.prev.insert(name.to_owned(), (rx, tx, g));
            }
        }
        if self.prev.len() > counted.len() {
            self.prev.retain(|_, (_, _, seen)| *seen == g);
        }
        rate
    }

    #[cfg(test)]
    fn tracked_len(&self) -> usize {
        self.prev.len()
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows, test))]
pub(super) mod hw_parsers;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod linux_ext;
#[cfg(target_os = "linux")]
pub use linux::{hidden_mounts, shadowed_mounts, unreadable_mounts, Collector};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_ext;
#[cfg(windows)]
pub use windows::Collector;

#[cfg(target_os = "macos")]
mod macos_ext;
#[cfg(any(target_os = "macos", target_os = "freebsd"))]
mod unix;
#[cfg(any(target_os = "macos", target_os = "freebsd"))]
pub use unix::Collector;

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
            containers_running: None,
            containers_total: None,
            containers: Vec::new(),
            gpus: Vec::new(),
            smart: Vec::new(),
            oom_kills: None,
            routes: Vec::new(),
            services: Vec::new(),
            unlocks: Vec::new(),
            pve: None,
            ssh_failed: None,
            ssh_status: None,
            ups: None,
            zfs: Vec::new(),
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
        assert!(!text.contains("containers"), "empty containers omitted: {text}");
        assert!(!text.contains("gpus"), "empty gpus omitted: {text}");
        assert!(!text.contains("smart"), "empty smart omitted: {text}");
        assert!(!text.contains("pve"), "absent pve omitted: {text}");
        assert!(!text.contains("ssh_failed"), "absent ssh_failed omitted: {text}");
        assert!(!text.contains("ssh_alert_ip"), "absent ssh_alert_ip omitted: {text}");
        assert!(!text.contains("ups"), "absent ups omitted: {text}");
        assert!(!text.contains("zfs"), "empty zfs omitted: {text}");
        assert!(!text.contains("null"), "report never emits null: {text}");

        // Populated v3.0 hardware/container extensions format to 2 decimals and omit optional sub-fields.
        let mut rich = m;
        rich.containers_running = Some(1);
        rich.containers_total = Some(2);
        rich.containers.push(ContainerInfo {
            name: "nginx".into(),
            image: "nginx:alpine".into(),
            state: "running".into(),
            status: "Up 2 hours".into(),
            cpu: 1.256,
            mem: 1048576,
        });
        rich.gpus.push(GpuInfo {
            name: "AMD Instinct".into(),
            util: 78.544,
            mem_used: 1024,
            mem_total: 4096,
            temp: Some(64.129),
            power_w: None,
        });
        rich.smart.push(SmartInfo {
            device: "nvme0n1".into(),
            model: "Samsung 990 PRO".into(),
            health: "ok".into(),
            temp: Some(41.0),
            wear_pct: Some(3),
            power_hours: None,
        });
        let rich_json = serde_json::to_value(&rich).unwrap().to_string();
        assert!(rich_json.contains(r#""containers_running":1"#), "{rich_json}");
        assert!(rich_json.contains(r#""cpu":1.26"#), "{rich_json}");
        assert!(rich_json.contains(r#""util":78.54"#), "{rich_json}");
        assert!(rich_json.contains(r#""temp":64.13"#), "{rich_json}");
        assert!(!rich_json.contains("power_w"), "{rich_json}");
        assert!(!rich_json.contains("power_hours"), "{rich_json}");
        assert!(!rich_json.contains("null"), "{rich_json}");
    }

    #[test]
    fn the_report_names_the_filter_in_force() {
        let ifaces = Ifaces::parse(" wan , -eth0 , lan ,").unwrap();
        assert_eq!(Collector::new(ifaces).collect().iface, "wan,-eth0,lan");
        #[cfg(not(windows))]
        for bad in ["eth0 eth1", "eth0\t1", "-", "eth0,-", "--eth0"] {
            assert!(Ifaces::parse(bad).is_err(), "{bad:?} must be refused");
        }
        #[cfg(windows)]
        {
            let win = Ifaces::parse(" Ethernet 2 , -Wi-Fi 2 , Local Area Connection ").unwrap();
            assert_eq!(win.spec, "Ethernet 2,-Wi-Fi 2,Local Area Connection");
            assert_eq!(win.only, vec!["Ethernet 2", "Local Area Connection"]);
            assert_eq!(win.skip, vec!["Wi-Fi 2"]);
            for bad in ["Ethernet\t2", "Wi-Fi\n2", "-", "Ethernet 2,-", "--Ethernet 2"] {
                assert!(Ifaces::parse(bad).is_err(), "{bad:?} must be refused");
            }
        }
        assert!(valid_iface_name("Ethernet 2", true));
        assert!(valid_iface_name("Wi-Fi 2", true));
        assert!(valid_iface_name("Local Area Connection", true));
        assert!(!valid_iface_name("Ethernet\t2", true));
        assert!(!valid_iface_name("Ethernet\n2", true));
        assert!(!valid_iface_name("-eth0", true));
        assert!(!valid_iface_name("eth0 eth1", false));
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
    fn a_wireguard_link_lends_only_a_public_v6() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(lends_address("wg0", ip("2401:b60:1c::5")));
        assert!(!lends_address("wg0", ip("203.0.113.9")));
        assert!(!lends_address("wg0", ip("10.0.0.2")));
        assert!(!lends_address("wg0", ip("fd00::2")));
        assert!(!lends_address("docker0", ip("2001:db8::1")));
        assert!(!lends_address("tailscale0", ip("2401:b60:1c::5")));
        for name in ["wgcf", "warp", "CloudflareWARP"] {
            assert!(!lends_address(name, ip("2606:4700:110:8a36::1")), "WARP under {name}");
        }
        assert!(lends_address("warp", ip("2401:b60:1c::6")));

        let held: Vec<IpAddr> = [("eth0", "10.0.0.2"), ("wg0", "10.9.0.2"), ("wg0", "2401:b60:1c::5")]
            .into_iter()
            .filter(|(n, a)| lends_address(n, ip(a)))
            .map(|(_, a)| ip(a))
            .collect();
        assert_eq!(pick(&held, &[]), ("10.0.0.2".to_owned(), "2401:b60:1c::5".to_owned()));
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
            "192.0.2.1",
            "192.88.99.1",
            "198.18.0.1",
            "198.19.255.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "fd42::1",
            "fc00::1",
            "fe80::1",
            "::1",
            "2001:0::1",
            "2001:2::1",
            "2001:10::1",
            "2001:20::1",
            "2001:30::1",
            "2001:db8::1",
            "2002::1",
            "2d00::1",
            "3000::1",
            "3fff::1",
            "3fff:1000::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_public(ip(s)), "{s}");
        }
        for s in [
            "1.1.1.1",
            "100.128.0.1",
            "198.20.0.1",
            "192.0.1.1",
            "192.0.192.1",
            "223.5.5.5",
            "192.0.0.9",
            "192.0.0.10",
            "192.175.48.1",
            "2401:b60:1c::5",
            "2001:1::1",
            "2001:3::1",
        ] {
            assert!(is_public(ip(s)), "{s}");
        }
    }

    #[test]
    fn net_rate_counts_each_interface_against_its_own_last_reading() {
        let mut tracker = NetRateTracker::default();
        let t0 = Instant::now();
        let at = |secs| t0 + std::time::Duration::from_secs(secs);
        assert_eq!(tracker.update(&[("eth0", 1000, 2000)], t0), (0, 0));
        assert_eq!(tracker.update(&[("eth0", 1200, 2400)], at(2)), (100, 200));
        assert_eq!(tracker.update(&[("eth0", 50, 60)], at(4)), (0, 0));
        assert_eq!(tracker.update(&[("eth0", 250, 460), ("eth1", 9_000_000, 9_000_000)], at(6)), (100, 200));
        assert_eq!(tracker.update(&[("eth0", 450, 860), ("eth1", 9_000_200, 9_000_400)], at(8)), (200, 400));
        // Removed interface is pruned in-place without disturbing survivors.
        assert_eq!(tracker.update(&[("eth0", 650, 1260)], at(10)), (100, 200));
        assert_eq!(tracker.tracked_len(), 1);
    }

    #[test]
    fn real_host_collection_is_sane() {
        let mut c = Collector::default();
        #[cfg(windows)]
        {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while !c.disk_metrics_ready() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            assert!(c.disk_metrics_ready(), "Windows disk collector did not produce a snapshot");
        }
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
                    while spin.elapsed() < std::time::Duration::from_millis(350) {
                        std::hint::black_box(0u64);
                    }
                });
            }
        });
        let busy = c.collect().cpu;
        assert!(busy > 50.0, "{busy}% with every core busy");
    }
}
