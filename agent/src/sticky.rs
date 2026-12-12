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

// Each policy describes how a metric is projected before comparing it
// with its cache. The registry below owns the wire name, order and bit.
macro_rules! field_value {
    (copy, $s:ident, $b:expr, $c:expr, $v:expr) => { $s.copy($b, $c, $v) };
    (text, $s:ident, $b:expr, $c:expr, $v:expr) => { $s.text($b, $c, &$v) };
    (slice, $s:ident, $b:expr, $c:expr, $v:expr) => { $s.slice($b, $c, &$v) };
    (reference, $s:ident, $b:expr, $c:expr, $v:expr) => { $s.opt_ref($b, $c, $v.as_ref()) };
    (rounded, $s:ident, $b:expr, $c:expr, $v:expr) => { $s.copy($b, $c, collect::round2($v)) };
    (load, $s:ident, $b:expr, $c:expr, $v:expr) => { $s.copy($b, $c, $v.map(collect::round2)) };
    (optional, $s:ident, $b:expr, $c:expr, $v:expr) => {
        $v.and_then(|n| $s.copy($b, $c, n))
    };
    (optional_round, $s:ident, $b:expr, $c:expr, $v:expr) => {
        $v.and_then(|n| $s.copy($b, $c, collect::round2(n)))
    };
    (positive, $s:ident, $b:expr, $c:expr, $v:expr) => {
        $v.filter(|&n| n > 0).and_then(|n| $s.copy($b, $c, n))
    };
}

macro_rules! define_sticky_codec {
    (
        sticky: [
            $( ($bit:expr, $field:ident, $store:ty, $view:ty, $kind:ident) ),+ $(,)?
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

        impl StickyEncoder {
            fn delta<'a>(&mut self, m: &'a Metrics) -> DeltaReport<'a> {
                let mut s = StickyBit { mask: self.mask, sent: &mut self.sent };
                DeltaReport {
                    $( $field: field_value!($kind, s, 1u64 << $bit, &mut self.cache.$field, m.$field), )+
                    $( $pfield: m.$pfield, )*
                }
            }
        }
    };
}

define_sticky_codec! {
    sticky: [
        (0, boot_id, String, &'a str, text),
        (1, iface, String, &'a str, text),
        (2, uptime, u64, u64, copy),
        (3, cpu, f64, f64, rounded),
        (4, cpu_steal, f64, f64, optional_round),
        (5, cpu_iowait, f64, f64, optional_round),
        (6, load, [f64; 3], [f64; 3], load),
        (7, mem_total, u64, u64, copy),
        (8, mem_used, u64, u64, copy),
        (9, mem_cached, u64, u64, optional),
        (10, swap_total, u64, u64, copy),
        (11, swap_used, u64, u64, copy),
        (12, disk_total, u64, u64, copy),
        (13, disk_used, u64, u64, copy),
        (14, disk_read, u64, u64, optional),
        (15, disk_write, u64, u64, optional),
        (16, disks, Vec<DiskMount>, &'a [DiskMount], slice),
        (17, net_rx_total, u64, u64, copy),
        (18, net_tx_total, u64, u64, copy),
        (19, net_rx, u64, u64, copy),
        (20, net_tx, u64, u64, copy),
        (21, tcp, u32, u32, copy),
        (22, udp, u32, u32, copy),
        (23, procs, u32, u32, copy),
        (24, temp, f64, f64, optional_round),
        (25, containers_running, u64, u64, optional),
        (26, containers_total, u64, u64, optional),
        (27, containers, Vec<ContainerInfo>, &'a [ContainerInfo], slice),
        (28, gpus, Vec<GpuInfo>, &'a [GpuInfo], slice),
        (29, smart, Vec<SmartInfo>, &'a [SmartInfo], slice),
        (30, oom_kills, u64, u64, optional),
        (31, routes, Vec<RouteInfo>, &'a [RouteInfo], slice),
        (32, services, Vec<ServiceStatus>, &'a [ServiceStatus], slice),
        (33, unlocks, Vec<UnlockInfo>, &'a [UnlockInfo], slice),
        (34, pve, Option<PveInfo>, &'a PveInfo, reference),
        (35, ssh_failed, u64, u64, positive),
        (36, ups, Option<UpsInfo>, &'a UpsInfo, reference),
        (37, zfs, Vec<ZfsPool>, &'a [ZfsPool], slice),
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
        let frame = RpcEnvelope { method: "report", params: self.delta(m) };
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
