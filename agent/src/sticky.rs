//! Compact bitmask-driven sticky report codec and JSON/CBOR RPC envelope writer.

use anyhow::{Context, Result};
use serde::Serialize;
use tokio_tungstenite::tungstenite::Message;

use crate::cbor_wire;
use crate::collect::{
    self, ContainerInfo, DiskMount, GpuInfo, Metrics, PveInfo, RouteInfo, ServiceStatus,
    SmartInfo, UnlockInfo, UpsInfo, ZfsPool,
};

#[derive(Serialize)]
struct RpcEnvelope<'a, T: Serialize> {
    method: &'a str,
    params: T,
}

pub fn encode_rpc<T: Serialize>(method: &str, params: T, use_cbor: bool) -> Result<Message> {
    let frame = RpcEnvelope { method, params };
    if use_cbor {
        if let Ok(val) = serde_json::to_value(&frame) {
            if let Ok(raw) = cbor_wire::encode(&val) {
                return Ok(Message::Binary(raw.into()));
            }
        }
    }
    Ok(Message::Text(serde_json::to_string(&frame)?.into()))
}

struct StickyBit<'a> {
    mask: u64,
    sent: &'a mut u64,
}

impl StickyBit<'_> {
    fn copy<T: Copy + PartialEq>(&mut self, bit: u64, slot: &mut T, val: T) -> Option<T> {
        if self.mask & bit == 0 {
            return Some(val);
        }
        if *self.sent & bit != 0 && *slot == val {
            return None;
        }
        *slot = val;
        *self.sent |= bit;
        Some(val)
    }

    fn text<'a>(&mut self, bit: u64, slot: &mut String, val: &'a str) -> Option<&'a str> {
        if self.mask & bit == 0 {
            return Some(val);
        }
        if *self.sent & bit != 0 && slot == val {
            return None;
        }
        slot.clear();
        slot.push_str(val);
        *self.sent |= bit;
        Some(val)
    }

    fn slice<'a, T: Clone + PartialEq>(
        &mut self,
        bit: u64,
        slot: &mut Vec<T>,
        val: &'a [T],
    ) -> Option<&'a [T]> {
        if val.is_empty() {
            return None;
        }
        if self.mask & bit == 0 {
            return Some(val);
        }
        if *self.sent & bit != 0 && slot.as_slice() == val {
            return None;
        }
        slot.clear();
        slot.extend_from_slice(val);
        *self.sent |= bit;
        Some(val)
    }

    fn opt_ref<'a, T: Clone + PartialEq>(
        &mut self,
        bit: u64,
        slot: &mut Option<T>,
        val: Option<&'a T>,
    ) -> Option<&'a T> {
        let item = val?;
        if self.mask & bit == 0 {
            return Some(item);
        }
        if *self.sent & bit != 0 && slot.as_ref() == Some(item) {
            return None;
        }
        *slot = Some(item.clone());
        *self.sent |= bit;
        Some(item)
    }
}

macro_rules! define_sticky_codec {
    (
        sticky: [
            $( ($bit:expr, $field:ident, $store:ty, $view:ty) ),+ $(,)?
        ],
        passthrough: [
            $( ($pfield:ident, $pview:ty) ),* $(,)?
        ]
    ) => {
        fn bit_for_key(key: &str) -> u64 {
            match key {
                $( stringify!($field) => 1u64 << $bit, )+
                _ => 0,
            }
        }

        #[derive(Default)]
        struct StickyCache {
            $( $field: $store, )+
        }

        #[derive(Serialize)]
        struct DeltaReport<'a> {
            $(
                #[serde(skip_serializing_if = "Option::is_none")]
                $field: Option<$view>,
            )+
            $(
                #[serde(skip_serializing_if = "Option::is_none")]
                $pfield: Option<$pview>,
            )*
        }
    };
}

define_sticky_codec! {
    sticky: [
        (0,  boot_id,            String,             &'a str),
        (1,  iface,              String,             &'a str),
        (2,  uptime,             u64,                u64),
        (3,  cpu,                f64,                f64),
        (4,  cpu_steal,          f64,                f64),
        (5,  cpu_iowait,         f64,                f64),
        (6,  load,               [f64; 3],           [f64; 3]),
        (7,  mem_total,          u64,                u64),
        (8,  mem_used,           u64,                u64),
        (9,  mem_cached,         u64,                u64),
        (10, swap_total,         u64,                u64),
        (11, swap_used,          u64,                u64),
        (12, disk_total,         u64,                u64),
        (13, disk_used,          u64,                u64),
        (14, disk_read,          u64,                u64),
        (15, disk_write,         u64,                u64),
        (16, disks,              Vec<DiskMount>,     &'a [DiskMount]),
        (17, net_rx_total,       u64,                u64),
        (18, net_tx_total,       u64,                u64),
        (19, net_rx,             u64,                u64),
        (20, net_tx,             u64,                u64),
        (21, tcp,                u32,                u32),
        (22, udp,                u32,                u32),
        (23, procs,              u32,                u32),
        (24, temp,               f64,                f64),
        (25, containers_running, u64,                u64),
        (26, containers_total,   u64,                u64),
        (27, containers,         Vec<ContainerInfo>, &'a [ContainerInfo]),
        (28, gpus,               Vec<GpuInfo>,       &'a [GpuInfo]),
        (29, smart,              Vec<SmartInfo>,     &'a [SmartInfo]),
        (30, oom_kills,          u64,                u64),
        (31, routes,             Vec<RouteInfo>,     &'a [RouteInfo]),
        (32, services,           Vec<ServiceStatus>, &'a [ServiceStatus]),
        (33, unlocks,            Vec<UnlockInfo>,    &'a [UnlockInfo]),
        (34, pve,                Option<PveInfo>,    &'a PveInfo),
        (35, ssh_failed,         u64,                u64),
        (36, ups,                Option<UpsInfo>,    &'a UpsInfo),
        (37, zfs,                Vec<ZfsPool>,       &'a [ZfsPool]),
    ],
    passthrough: [
        (ssh_status, &'a str),
    ]
}

#[derive(Default)]
pub struct StickyEncoder {
    mask: u64,
    sent: u64,
    cache: StickyCache,
}

impl StickyEncoder {
    pub fn from_keys(keys: Vec<String>) -> Self {
        let mask = keys.iter().fold(0u64, |acc, k| acc | bit_for_key(k));
        Self { mask, sent: 0, cache: StickyCache::default() }
    }

    pub fn encode_report(&mut self, m: &Metrics, scratch: &mut Vec<u8>, use_cbor: bool) -> Result<Message> {
        let mut s = StickyBit { mask: self.mask, sent: &mut self.sent };
        let c = &mut self.cache;

        let delta = DeltaReport {
            boot_id: s.text(1 << 0, &mut c.boot_id, &m.boot_id),
            iface: s.text(1 << 1, &mut c.iface, &m.iface),
            uptime: s.copy(1 << 2, &mut c.uptime, m.uptime),
            cpu: s.copy(1 << 3, &mut c.cpu, collect::round2(m.cpu)),
            cpu_steal: m.cpu_steal.and_then(|v| s.copy(1 << 4, &mut c.cpu_steal, collect::round2(v))),
            cpu_iowait: m.cpu_iowait.and_then(|v| s.copy(1 << 5, &mut c.cpu_iowait, collect::round2(v))),
            load: s.copy(1 << 6, &mut c.load, m.load.map(collect::round2)),
            mem_total: s.copy(1 << 7, &mut c.mem_total, m.mem_total),
            mem_used: s.copy(1 << 8, &mut c.mem_used, m.mem_used),
            mem_cached: m.mem_cached.and_then(|v| s.copy(1 << 9, &mut c.mem_cached, v)),
            swap_total: s.copy(1 << 10, &mut c.swap_total, m.swap_total),
            swap_used: s.copy(1 << 11, &mut c.swap_used, m.swap_used),
            disk_total: s.copy(1 << 12, &mut c.disk_total, m.disk_total),
            disk_used: s.copy(1 << 13, &mut c.disk_used, m.disk_used),
            disk_read: m.disk_read.and_then(|v| s.copy(1 << 14, &mut c.disk_read, v)),
            disk_write: m.disk_write.and_then(|v| s.copy(1 << 15, &mut c.disk_write, v)),
            disks: s.slice(1 << 16, &mut c.disks, &m.disks),
            net_rx_total: s.copy(1 << 17, &mut c.net_rx_total, m.net_rx_total),
            net_tx_total: s.copy(1 << 18, &mut c.net_tx_total, m.net_tx_total),
            net_rx: s.copy(1 << 19, &mut c.net_rx, m.net_rx),
            net_tx: s.copy(1 << 20, &mut c.net_tx, m.net_tx),
            tcp: s.copy(1 << 21, &mut c.tcp, m.tcp),
            udp: s.copy(1 << 22, &mut c.udp, m.udp),
            procs: s.copy(1 << 23, &mut c.procs, m.procs),
            temp: m.temp.and_then(|v| s.copy(1 << 24, &mut c.temp, collect::round2(v))),
            containers_running: m
                .containers_running
                .and_then(|v| s.copy(1 << 25, &mut c.containers_running, v)),
            containers_total: m
                .containers_total
                .and_then(|v| s.copy(1 << 26, &mut c.containers_total, v)),
            containers: s.slice(1 << 27, &mut c.containers, &m.containers),
            gpus: s.slice(1 << 28, &mut c.gpus, &m.gpus),
            smart: s.slice(1 << 29, &mut c.smart, &m.smart),
            oom_kills: m.oom_kills.and_then(|v| s.copy(1 << 30, &mut c.oom_kills, v)),
            routes: s.slice(1 << 31, &mut c.routes, &m.routes),
            services: s.slice(1 << 32, &mut c.services, &m.services),
            unlocks: s.slice(1 << 33, &mut c.unlocks, &m.unlocks),
            pve: s.opt_ref(1 << 34, &mut c.pve, m.pve.as_ref()),
            ssh_failed: m
                .ssh_failed
                .filter(|&n| n > 0)
                .and_then(|v| s.copy(1 << 35, &mut c.ssh_failed, v)),
            ups: s.opt_ref(1 << 36, &mut c.ups, m.ups.as_ref()),
            zfs: s.slice(1 << 37, &mut c.zfs, &m.zfs),
            ssh_status: m.ssh_status,
        };

        let frame = RpcEnvelope { method: "report", params: delta };
        if use_cbor {
            if let Ok(val) = serde_json::to_value(&frame) {
                scratch.clear();
                if cbor_wire::encode_into(&val, scratch).is_ok() {
                    return Ok(Message::Binary(scratch.clone().into()));
                }
            }
        }
        scratch.clear();
        serde_json::to_writer(&mut *scratch, &frame)?;
        let utf8 = std::str::from_utf8(scratch).context("report utf8")?;
        Ok(Message::Text(utf8.into()))
    }
}
