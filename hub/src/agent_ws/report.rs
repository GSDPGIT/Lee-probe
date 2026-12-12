//! Typed agent telemetry payload definitions, sanitization deserializers,
//! sticky field recovery, and minute-level aggregation.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Number, Value};

pub(super) const MAX_DISKS: usize = 16;
pub(super) const MAX_CONTAINERS: usize = 32;
pub(super) const MAX_GPUS: usize = 8;
pub(super) const MAX_SMART: usize = 16;
pub(super) const MAX_ROUTES: usize = 16;
pub const MAX_SERVICES: usize = 32;
pub(super) const MAX_UNLOCKS: usize = 16;
pub(super) const MAX_PVE_GUESTS: usize = 64;
pub(super) const MAX_ZFS_POOLS: usize = 16;
pub(super) const IFACE_MAX_BYTES: usize = 1024;

pub(super) const STICKY_KEYS: [&str; 5] = [
    "boot_id",
    "iface",
    "mem_total",
    "swap_total",
    "disk_total",
];

const AVG_FLOATS: [&str; 3] = ["cpu", "cpu_steal", "temp"];
const AVG_INTS: [&str; 8] = [
    "mem_used",
    "swap_used",
    "disk_used",
    "tcp",
    "udp",
    "procs",
    "disk_read",
    "disk_write",
];
const MAX_FLOATS: [(&str, &str); 1] = [("cpu", "cpu_max")];
const MAX_INTS: [(&str, &str); 2] = [("net_rx", "net_rx_max"), ("net_tx", "net_tx_max")];

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct OpsIdentity {
    pub node: String,
    pub deployment: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct OpsReply {
    #[serde(default)]
    pub req_id: String,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub data: Value,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DiskMount {
    pub fs: String,
    pub mount: String,
    pub total: u64,
    pub used: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
pub struct ContainerInfo {
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub cpu: f64,
    #[serde(default)]
    pub image: String,
    #[serde(default)]
    pub mem: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
pub struct GpuInfo {
    #[serde(default)]
    pub mem_total: u64,
    #[serde(default)]
    pub mem_used: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub power_w: f64,
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub temp: f64,
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub util: f64,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
pub struct SmartInfo {
    #[serde(default)]
    pub device: String,
    #[serde(default)]
    pub health: String,
    #[serde(default)]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub power_hours: Option<u64>,
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub temp: f64,
    #[serde(default, deserialize_with = "de_opt_wear", skip_serializing_if = "Option::is_none")]
    pub wear_pct: Option<u8>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct RouteInfo {
    #[serde(default)]
    pub carrier: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub line: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u32>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ServiceStatus {
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub target: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct UnlockInfo {
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub service: String,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
pub struct PveGuest {
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub cpu: f64,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub mem: u64,
    #[serde(default)]
    pub mem_max: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub vmid: u32,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
pub struct PveInfo {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub guests: Vec<PveGuest>,
    #[serde(default)]
    pub lxc_running: u32,
    #[serde(default)]
    pub lxc_total: u32,
    #[serde(default)]
    pub qemu_running: u32,
    #[serde(default)]
    pub qemu_total: u32,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
pub struct UpsInfo {
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub charge_pct: f64,
    #[serde(default, deserialize_with = "de_nonneg_f64")]
    pub load_pct: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub power_w: Option<f64>,
    #[serde(default, alias = "runtime_s", skip_serializing_if = "Option::is_none")]
    pub runtime_secs: Option<u64>,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ZfsPool {
    #[serde(default)]
    pub alloc: u64,
    #[serde(default)]
    pub errors: u64,
    #[serde(default)]
    pub frag_pct: u8,
    #[serde(default)]
    pub free: u64,
    #[serde(default)]
    pub health: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub size: u64,
}

fn de_nonneg_f64<'de, D: serde::Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let val = Option::<f64>::deserialize(d)?.unwrap_or(0.0);
    Ok(if val.is_finite() && val >= 0.0 { val } else { 0.0 })
}

fn de_opt_wear<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u8>, D::Error> {
    Ok(Option::<u64>::deserialize(d)?.map(|v| v.min(100) as u8))
}

fn de_present<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(d).map(Some)
}

fn de_iface<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) if s.len() <= IFACE_MAX_BYTES => Some(s),
        _ => None,
    })
}

fn de_ssh_ip<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) if !s.is_empty() && s.len() <= 96 => {
            let cleaned = crate::db::reported_text(&s, 64);
            (!cleaned.is_empty()).then_some(cleaned)
        }
        _ => None,
    })
}

fn de_ssh_status<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(Value::deserialize(d)?
        .as_str()
        .filter(|s| matches!(*s, "file" | "journal" | "unavailable"))
        .map(str::to_owned))
}

fn de_disks<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<DiskMount>>, D::Error> {
    let mut items = Vec::<DiskMount>::deserialize(d)?;
    items.truncate(MAX_DISKS);
    for entry in &mut items {
        entry.mount = crate::db::reported_text(&entry.mount, 256);
        entry.fs = crate::db::reported_text(&entry.fs, 64);
    }
    Ok(Some(items))
}

fn de_containers<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<ContainerInfo>>, D::Error> {
    let mut items = Vec::<ContainerInfo>::deserialize(d)?;
    items.truncate(MAX_CONTAINERS);
    for c in &mut items {
        c.name = crate::db::reported_text(&c.name, 128);
        c.image = crate::db::reported_text(&c.image, 256);
        c.state = crate::db::reported_text(&c.state, 32);
        c.status = crate::db::reported_text(&c.status, 128);
    }
    Ok(Some(items))
}

fn de_gpus<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<GpuInfo>>, D::Error> {
    let mut items = Vec::<GpuInfo>::deserialize(d)?;
    items.truncate(MAX_GPUS);
    for g in &mut items {
        g.name = crate::db::reported_text(&g.name, 128);
        g.util = g.util.clamp(0.0, 100.0);
    }
    Ok(Some(items))
}

fn de_smart<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<SmartInfo>>, D::Error> {
    let mut items = Vec::<SmartInfo>::deserialize(d)?;
    items.truncate(MAX_SMART);
    for s in &mut items {
        s.device = crate::db::reported_text(&s.device, 64);
        s.model = crate::db::reported_text(&s.model, 128);
        s.health = crate::db::reported_text(&s.health, 16);
    }
    Ok(Some(items))
}

fn de_routes<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<RouteInfo>>, D::Error> {
    let mut items = Vec::<RouteInfo>::deserialize(d)?;
    items.truncate(MAX_ROUTES);
    for r in &mut items {
        r.carrier = crate::db::reported_text(&r.carrier, 16);
        r.detail = crate::db::reported_text(&r.detail, 128);
        r.line = crate::db::reported_text(&r.line, 64);
    }
    Ok((!items.is_empty()).then_some(items))
}

fn de_services<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<ServiceStatus>>, D::Error> {
    let mut items = Vec::<ServiceStatus>::deserialize(d)?;
    items.truncate(MAX_SERVICES);
    for s in &mut items {
        s.detail = crate::db::reported_text(&s.detail, 128);
        s.kind = crate::db::reported_text(&s.kind, 16);
        s.name = crate::db::reported_text(&s.name, 64);
        s.target = crate::db::reported_text(&s.target, 128);
    }
    Ok((!items.is_empty()).then_some(items))
}

fn de_unlocks<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<UnlockInfo>>, D::Error> {
    let mut items = Vec::<UnlockInfo>::deserialize(d)?;
    items.truncate(MAX_UNLOCKS);
    for u in &mut items {
        u.region = crate::db::reported_text(&u.region, 16);
        u.service = crate::db::reported_text(&u.service, 32);
        u.status = crate::db::reported_text(&u.status, 16);
    }
    Ok((!items.is_empty()).then_some(items))
}

fn de_pve<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<PveInfo>, D::Error> {
    let Some(mut pve) = Option::<PveInfo>::deserialize(d)? else {
        return Ok(None);
    };
    pve.guests.truncate(MAX_PVE_GUESTS);
    for guest in &mut pve.guests {
        guest.kind = crate::db::reported_text(&guest.kind, 16);
        guest.name = crate::db::reported_text(&guest.name, 64);
        guest.status = crate::db::reported_text(&guest.status, 24);
    }
    Ok(Some(pve))
}

fn de_ups<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<UpsInfo>, D::Error> {
    let Some(mut ups) = Option::<UpsInfo>::deserialize(d)? else {
        return Ok(None);
    };
    ups.status = crate::db::reported_text(&ups.status, 32);
    ups.charge_pct = ups.charge_pct.clamp(0.0, 100.0);
    ups.load_pct = ups.load_pct.clamp(0.0, 200.0);
    if ups.power_w.is_some_and(|w| !w.is_finite() || w < 0.0) {
        ups.power_w = None;
    }
    Ok(Some(ups))
}

fn de_zfs<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<ZfsPool>>, D::Error> {
    let Some(mut pools) = Option::<Vec<ZfsPool>>::deserialize(d)? else {
        return Ok(None);
    };
    pools.truncate(MAX_ZFS_POOLS);
    for pool in &mut pools {
        pool.name = crate::db::reported_text(&pool.name, 64);
        pool.health = crate::db::reported_text(&pool.health, 24);
        pool.frag_pct = pool.frag_pct.min(100);
    }
    Ok((!pools.is_empty()).then_some(pools))
}

macro_rules! define_report {
    ($($field:ident),* $(,)?) => {
        #[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
        pub struct Report {
            #[serde(default, deserialize_with = "de_present", skip_serializing_if = "Option::is_none")]
            pub(super) boot_id: Option<Value>,
            #[serde(default, deserialize_with = "de_iface", skip_serializing_if = "Option::is_none")]
            iface: Option<String>,
            #[serde(default, deserialize_with = "de_present", skip_serializing_if = "Option::is_none")]
            pub(super) load: Option<[Number; 3]>,
            #[serde(default, deserialize_with = "de_disks", skip_serializing_if = "Option::is_none")]
            disks: Option<Vec<DiskMount>>,
            #[serde(default, deserialize_with = "de_containers", skip_serializing_if = "Option::is_none")]
            containers: Option<Vec<ContainerInfo>>,
            #[serde(default, deserialize_with = "de_gpus", skip_serializing_if = "Option::is_none")]
            gpus: Option<Vec<GpuInfo>>,
            #[serde(default, deserialize_with = "de_smart", skip_serializing_if = "Option::is_none")]
            smart: Option<Vec<SmartInfo>>,
            #[serde(default, deserialize_with = "de_routes", skip_serializing_if = "Option::is_none")]
            routes: Option<Vec<RouteInfo>>,
            #[serde(default, deserialize_with = "de_services", skip_serializing_if = "Option::is_none")]
            services: Option<Vec<ServiceStatus>>,
            #[serde(default, deserialize_with = "de_unlocks", skip_serializing_if = "Option::is_none")]
            unlocks: Option<Vec<UnlockInfo>>,
            #[serde(default, deserialize_with = "de_pve", skip_serializing_if = "Option::is_none")]
            pve: Option<PveInfo>,
            #[serde(default, deserialize_with = "de_ups", skip_serializing_if = "Option::is_none")]
            ups: Option<UpsInfo>,
            #[serde(default, deserialize_with = "de_zfs", skip_serializing_if = "Option::is_none")]
            zfs: Option<Vec<ZfsPool>>,
            #[serde(default, deserialize_with = "de_ssh_ip", skip_serializing)]
            pub(super) ssh_alert_ip: Option<String>,
            #[serde(default, deserialize_with = "de_ssh_status", skip_serializing_if = "Option::is_none")]
            ssh_status: Option<String>,
            $(
                #[serde(default, deserialize_with = "de_present", skip_serializing_if = "Option::is_none")]
                pub(super) $field: Option<Number>,
            )*
        }

        impl Report {
            pub(super) fn numeric_entries(&self) -> [(&'static str, &Option<Number>); [$(stringify!($field)),*].len()] {
                [$((stringify!($field), &self.$field)),*]
            }

            pub(crate) fn figure(&self, key: &str) -> Option<&Number> {
                match key {
                    $(stringify!($field) => self.$field.as_ref(),)*
                    _ => None,
                }
            }
        }
    };
}

define_report!(
    uptime,
    cpu,
    cpu_steal,
    cpu_iowait,
    mem_total,
    mem_used,
    mem_cached,
    swap_total,
    swap_used,
    disk_total,
    disk_used,
    disk_read,
    disk_write,
    net_rx_total,
    net_tx_total,
    net_rx,
    net_tx,
    tcp,
    udp,
    procs,
    temp,
    containers_running,
    containers_total,
    oom_kills,
    ssh_failed,
);

impl Report {
    pub(super) fn parse(raw: &str) -> Result<Self> {
        anyhow::ensure!(raw.trim_start().starts_with('{'), "report must be an object");
        Ok(serde_json::from_str(raw)?)
    }

    pub(super) fn extract_sticky(raw: &str) -> Option<Self> {
        #[derive(Deserialize)]
        struct StickySubset {
            #[serde(default, deserialize_with = "de_present")]
            boot_id: Option<Value>,
            #[serde(default, deserialize_with = "de_iface")]
            iface: Option<String>,
            #[serde(default, deserialize_with = "de_present")]
            mem_total: Option<Number>,
            #[serde(default, deserialize_with = "de_present")]
            swap_total: Option<Number>,
            #[serde(default, deserialize_with = "de_present")]
            disk_total: Option<Number>,
        }
        if !raw.trim_start().starts_with('{') {
            return None;
        }
        let s: StickySubset = serde_json::from_str(raw).ok()?;
        Some(Self {
            boot_id: s.boot_id,
            iface: s.iface,
            mem_total: s.mem_total,
            swap_total: s.swap_total,
            disk_total: s.disk_total,
            ..Self::default()
        })
    }

    pub(crate) fn load(&self) -> Option<&[Number; 3]> {
        self.load.as_ref()
    }
    pub(crate) fn iface(&self) -> Option<&str> {
        self.iface.as_deref()
    }
    pub(crate) fn disks(&self) -> Option<&[DiskMount]> {
        self.disks.as_deref()
    }
    pub(crate) fn containers(&self) -> Option<&[ContainerInfo]> {
        self.containers.as_deref()
    }
    pub(crate) fn gpus(&self) -> Option<&[GpuInfo]> {
        self.gpus.as_deref()
    }
    pub(crate) fn smart(&self) -> Option<&[SmartInfo]> {
        self.smart.as_deref()
    }
    pub(crate) fn routes(&self) -> Option<&[RouteInfo]> {
        self.routes.as_deref()
    }
    pub(crate) fn services(&self) -> Option<&[ServiceStatus]> {
        self.services.as_deref()
    }
    pub(crate) fn unlocks(&self) -> Option<&[UnlockInfo]> {
        self.unlocks.as_deref()
    }
    pub(crate) fn pve(&self) -> Option<&PveInfo> {
        self.pve.as_ref()
    }
    pub(crate) fn ssh_status(&self) -> Option<&str> {
        self.ssh_status.as_deref()
    }
    pub(crate) fn ups(&self) -> Option<&UpsInfo> {
        self.ups.as_ref()
    }
    pub(crate) fn zfs(&self) -> Option<&[ZfsPool]> {
        self.zfs.as_deref()
    }
    pub(crate) fn boot_id_str(&self) -> Option<&str> {
        self.boot_id
            .as_ref()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    pub(super) fn carries(&self, key: &str) -> bool {
        match key {
            "boot_id" => self.boot_id.as_ref().is_some_and(|v| !v.is_null() && *v != ""),
            "iface" => self.iface.is_some(),
            "load" => self.load.is_some(),
            "disks" => self.disks.is_some(),
            "containers" => self.containers.is_some(),
            "gpus" => self.gpus.is_some(),
            "smart" => self.smart.is_some(),
            "routes" => self.routes.is_some(),
            "services" => self.services.is_some(),
            "unlocks" => self.unlocks.is_some(),
            "ssh_status" => self.ssh_status.is_some(),
            "pve" => self.pve.is_some(),
            "ups" => self.ups.is_some(),
            "zfs" => self.zfs.is_some(),
            _ => self.figure(key).is_some(),
        }
    }

    pub(super) fn sync_sticky(&mut self, cache: &mut Self) {
        fn merge<T: Clone + PartialEq>(slot: &mut Option<T>, held: &mut Option<T>) {
            match (&*slot, &*held) {
                (Some(val), _) if held.as_ref() != Some(val) => *held = Some(val.clone()),
                (None, Some(val)) => *slot = Some(val.clone()),
                _ => {}
            }
        }
        merge(&mut self.boot_id, &mut cache.boot_id);
        merge(&mut self.iface, &mut cache.iface);
        merge(&mut self.mem_total, &mut cache.mem_total);
        merge(&mut self.swap_total, &mut cache.swap_total);
        merge(&mut self.disk_total, &mut cache.disk_total);
    }
}

#[derive(Debug, Default)]
pub(super) struct MinuteRollup {
    totals: [f64; AVG_FLOATS.len() + AVG_INTS.len()],
    hits: [f64; AVG_FLOATS.len() + AVG_INTS.len()],
    samples: f64,
    highs: [f64; MAX_FLOATS.len() + MAX_INTS.len()],
}

impl MinuteRollup {
    pub(super) fn fold(&mut self, rep: &Report) {
        for (idx, key) in AVG_FLOATS.iter().chain(&AVG_INTS).enumerate() {
            if let Some(val) = rep.figure(key).and_then(Number::as_f64) {
                self.totals[idx] += val;
                self.hits[idx] += 1.0;
            }
        }
        for (high, (key, _)) in self.highs.iter_mut().zip(MAX_FLOATS.iter().chain(&MAX_INTS)) {
            if let Some(val) = rep.figure(key).and_then(Number::as_f64) {
                *high = high.max(val);
            }
        }
        self.samples += 1.0;
    }

    pub(super) fn apply(&self, row: &mut Value) {
        let Some(map) = row.as_object_mut() else {
            return;
        };
        if self.samples == 0.0 {
            return;
        }
        for (idx, key) in AVG_FLOATS.iter().chain(&AVG_INTS).enumerate() {
            let n = self.hits[idx];
            if n == 0.0 {
                continue;
            }
            let mean = self.totals[idx] / n;
            let val = if idx < AVG_FLOATS.len() {
                json!(mean)
            } else {
                json!(mean.round() as i64)
            };
            map.insert((*key).to_owned(), val);
        }
        for (idx, (peak, (_, col))) in self
            .highs
            .iter()
            .zip(MAX_FLOATS.iter().chain(&MAX_INTS))
            .enumerate()
        {
            let val = if idx < MAX_FLOATS.len() {
                json!(peak)
            } else {
                json!(*peak as i64)
            };
            map.insert((*col).to_owned(), val);
        }
    }
}
