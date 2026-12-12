//! Public & authenticated read views, snapshot caching, history queries, and FX rates.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLockReadGuard, RwLockWriteGuard, TryLockError};

use axum::body::Bytes;
use axum::extract::ws::Utf8Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::guard::{accepts, answer, can_read_node, fail, lock_sync, with_public_cors, ViewerUser, HISTORY_GATE};
use super::live_ws::DeltaSnapshot;
use crate::agent_ws::{self, Agent};
use crate::db::{self, Node, SessionMeta, Traffic};
use crate::zone::Zone;
use crate::{App, Shared};

pub(crate) const PUBLIC_METRICS: [&str; 38] = [
    "containers",
    "containers_running",
    "containers_total",
    "cpu",
    "cpu_iowait",
    "cpu_steal",
    "disk_read",
    "disk_total",
    "disk_used",
    "disk_write",
    "disks",
    "gpus",
    "load",
    "mem_cached",
    "mem_total",
    "mem_used",
    "month_rx",
    "month_tx",
    "net_rx",
    "net_tx",
    "oom_kills",
    "procs",
    "pve",
    "routes",
    "services",
    "smart",
    "ssh_failed",
    "swap_total",
    "swap_used",
    "tcp",
    "temp",
    "total_rx",
    "total_tx",
    "udp",
    "unlocks",
    "ups",
    "uptime",
    "zfs",
];

pub(crate) const SNAPSHOT_TTL_MS: i64 = 1_900;
pub(crate) static SNAPSHOT_GEN: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct SlaCache {
    pub(crate) at_sec: i64,
    pub(crate) by_node: HashMap<i64, db::NodeSla>,
    pub(crate) diag_at_sec: i64,
    pub(crate) diag_by_node: HashMap<i64, db::ProbeDiagSummary>,
}

#[derive(Clone, Default)]
pub struct Frame {
    pub(crate) at: i64,
    pub(crate) json: Utf8Bytes,
    pub(crate) gzip: Option<Bytes>,
    pub(crate) delta: Option<Arc<DeltaSnapshot>>,
}

#[derive(Serialize)]
pub(crate) struct Address<'a> {
    pub(crate) address: &'a str,
    pub(crate) source: &'a str,
}

pub(crate) struct MetricsView<'a> {
    pub(crate) report: &'a agent_ws::Report,
    pub(crate) traffic: &'a Traffic,
    pub(crate) full: bool,
    pub(crate) strip_hardware: bool,
}

impl Serialize for MetricsView<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;

        let mut map = serializer.serialize_map(None)?;
        let mut iface = if self.full { self.report.iface() } else { None };
        let totals: [i64; agent_ws::INJECTED.len()] = [
            self.traffic.total_rx,
            self.traffic.total_tx,
            self.traffic.month_rx,
            self.traffic.month_tx,
        ];

        for key in PUBLIC_METRICS {
            if let Some(val) = iface.filter(|_| "iface" < key) {
                map.serialize_entry("iface", val)?;
                iface = None;
            }
            if self.strip_hardware
                && matches!(
                    key,
                    "containers"
                        | "containers_running"
                        | "containers_total"
                        | "disks"
                        | "gpus"
                        | "pve"
                        | "smart"
                        | "ups"
                        | "zfs"
                )
            {
                continue;
            }
            if let Some(pos) = agent_ws::INJECTED.iter().position(|k| *k == key) {
                map.serialize_entry(key, &totals[pos])?;
                continue;
            }
            match key {
                "load" => {
                    if let Some(v) = self.report.load() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "disks" => {
                    if let Some(v) = self.report.disks() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "containers" => {
                    if let Some(v) = self.report.containers() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "gpus" => {
                    if let Some(v) = self.report.gpus() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "pve" => {
                    if let Some(v) = self.report.pve() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "routes" => {
                    if let Some(v) = self.report.routes() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "services" => {
                    if let Some(v) = self.report.services() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "smart" => {
                    if let Some(v) = self.report.smart() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "ssh_failed" => {
                    if let Some(v) = self.report.figure(key) {
                        map.serialize_entry(key, v)?;
                    }
                    if self.full {
                        if let Some(status) = self.report.ssh_status() {
                            map.serialize_entry("ssh_status", status)?;
                        }
                    }
                }
                "unlocks" => {
                    if let Some(v) = self.report.unlocks() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "ups" => {
                    if let Some(v) = self.report.ups() {
                        map.serialize_entry(key, v)?;
                    }
                }
                "zfs" => {
                    if let Some(v) = self.report.zfs() {
                        map.serialize_entry(key, v)?;
                    }
                }
                _ => {
                    if let Some(v) = self.report.figure(key) {
                        map.serialize_entry(key, v)?;
                    }
                }
            }
        }
        if let Some(val) = iface {
            map.serialize_entry("iface", val)?;
        }
        map.end()
    }
}

#[derive(Serialize)]
pub(crate) struct NodeView<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) addresses: Option<Vec<Address<'a>>>,
    pub(crate) agent_version: &'a str,
    pub(crate) arch: &'a str,
    pub(crate) billing_cycle: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) billing_timezone: Option<&'a str>,
    pub(crate) country: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) country_auto: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) country_pin: Option<&'a str>,
    pub(crate) cpu_cores: i64,
    pub(crate) cpu_name: &'a str,
    pub(crate) currency: &'a str,
    pub(crate) day_rx: i64,
    pub(crate) day_tx: i64,
    pub(crate) disk_total: i64,
    pub(crate) expires_at: Option<&'a str>,
    pub(crate) expires_in: Option<i64>,
    pub(crate) group: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hostname: Option<&'a str>,
    pub(crate) id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) interval: Option<Option<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ip: Option<&'a str>,
    #[serde(skip_serializing_if = "str::is_empty")]
    pub(crate) ip_rir_country: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ipv4: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ipv4_auto: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ipv4_pin: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ipv6: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ipv6_auto: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ipv6_pin: Option<&'a str>,
    pub(crate) kernel: &'a str,
    pub(crate) last_seen: i64,
    pub(crate) last_seen_ago: Option<i64>,
    pub(crate) mem_total: i64,
    pub(crate) metrics: Option<MetricsView<'a>>,
    pub(crate) month_rx: i64,
    pub(crate) month_start: &'a str,
    pub(crate) month_tx: i64,
    pub(crate) month_used: i64,
    pub(crate) mute_until: i64,
    pub(crate) name: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    pub(crate) net_diag: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) notify: Option<bool>,
    pub(crate) online: bool,
    pub(crate) os: &'a str,
    pub(crate) price: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) probe_extra: Option<i64>,
    pub(crate) public: bool,
    pub(crate) public_remark: &'a str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) rbl_hits: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) remark: Option<&'a str>,
    pub(crate) sla_30d: Option<f64>,
    pub(crate) sort: i64,
    pub(crate) swap_total: i64,
    pub(crate) total_rx: i64,
    pub(crate) total_tx: i64,
    pub(crate) traffic_base: u32,
    pub(crate) traffic_limit: i64,
    pub(crate) traffic_mode: &'a str,
    pub(crate) traffic_reset_day: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) traffic_reset_time: Option<u32>,
    pub(crate) uptime_bars: Option<[u8; 30]>,
    pub(crate) virt: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) watch_targets: Option<&'a str>,
}

fn select_addresses<'a>(
    exits: [&'a str; 2],
    ifaces: (&'a str, &'a str),
    pins: (&'a str, &'a str),
) -> Vec<(&'a str, &'static str)> {
    let is_public_family = |raw: &str, want_v6: bool| {
        raw.parse::<IpAddr>()
            .is_ok_and(|addr| addr.is_ipv6() == want_v6 && agent_ws::public(addr))
    };
    let resolve_family = |pin: &'a str, iface: &'a str, want_v6: bool| {
        if !pin.is_empty() {
            Some((pin, "manual"))
        } else if is_public_family(iface, want_v6) {
            Some((iface, "interface"))
        } else if iface.is_empty() {
            None
        } else {
            exits
                .into_iter()
                .find(|ip| is_public_family(ip, want_v6))
                .map(|ip| (ip, "exit"))
        }
    };
    let preferred: Vec<_> = [
        resolve_family(pins.0, ifaces.0, false),
        resolve_family(pins.1, ifaces.1, true),
    ]
    .into_iter()
    .flatten()
    .collect();
    if !preferred.is_empty() {
        return preferred;
    }
    let iface_fallback: Vec<_> = [ifaces.0, ifaces.1]
        .into_iter()
        .filter(|addr| !addr.is_empty())
        .map(|addr| (addr, "interface"))
        .collect();
    if !iface_fallback.is_empty() {
        return iface_fallback;
    }
    if exits[0].is_empty() {
        Vec::new()
    } else {
        vec![(exits[0], "connection")]
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_node_view<'a>(
    node: &'a Node,
    agent: Option<&'a Agent>,
    traffic: &'a Traffic,
    sla: db::NodeSla,
    full: bool,
    now: DateTime<Utc>,
    hub_zone: &Zone,
    diag: Option<db::ProbeDiagSummary>,
) -> NodeView<'a> {
    let live_cap = |field: &str, stored: i64| {
        agent
            .and_then(|a| a.metrics.as_ref()?.figure(field)?.as_i64())
            .unwrap_or(stored)
    };
    let last_seen = agent.map(|a| a.last_seen).filter(|ts| *ts > 0).unwrap_or(node.last_seen);
    let online = agent.is_some();
    let net_diag = crate::netdiag::diagnose_node(
        online,
        last_seen,
        node.down_since,
        node.mute_until,
        now.timestamp(),
        diag,
    );
    let gated = |value: &'a str| if full { Some(value) } else { None };
    let ifaces = (node.ipv4.as_str(), node.ipv6.as_str());
    let pins = (node.ipv4_pin.as_str(), node.ipv6_pin.as_str());
    let exits = [node.ip.as_str(), node.ip_other.as_str()];
    let auto_addr = |override_pins: (&'a str, &'a str), want_v6: bool| {
        if !full {
            return None;
        }
        let chosen = select_addresses(exits, ifaces, override_pins)
            .into_iter()
            .find(|(addr, _)| addr.contains(':') == want_v6)
            .map_or("", |(addr, _)| addr);
        Some(chosen)
    };
    let expires_in = node
        .expires_at
        .as_deref()
        .and_then(|raw| raw.parse::<NaiveDate>().ok())
        .map(|exp| (exp - Zone::billing(&node.billing_timezone, hub_zone).date(now)).num_days());

    NodeView {
        addresses: if full {
            Some(
                select_addresses(exits, ifaces, pins)
                    .into_iter()
                    .map(|(address, source)| Address { address, source })
                    .collect(),
            )
        } else {
            None
        },
        agent_version: &node.agent_version,
        arch: &node.arch,
        billing_cycle: &node.billing_cycle,
        billing_timezone: gated(&node.billing_timezone),
        country: if node.country_pin.is_empty() { &node.country } else { &node.country_pin },
        country_auto: gated(&node.country),
        country_pin: gated(&node.country_pin),
        cpu_cores: node.cpu_cores,
        cpu_name: &node.cpu_name,
        currency: &node.currency,
        day_rx: traffic.day_rx,
        day_tx: traffic.day_tx,
        disk_total: live_cap("disk_total", node.disk_total),
        expires_at: node.expires_at.as_deref(),
        expires_in,
        group: &node.group,
        hostname: gated(&node.hostname),
        id: node.id,
        interval: if full { Some(agent.and_then(Agent::interval)) } else { None },
        ip: gated(&node.ip),
        ip_rir_country: &node.ip_rir_country,
        ipv4: gated(&node.ipv4),
        ipv4_auto: auto_addr(("", pins.1), false),
        ipv4_pin: gated(&node.ipv4_pin),
        ipv6: gated(&node.ipv6),
        ipv6_auto: auto_addr((pins.0, ""), true),
        ipv6_pin: gated(&node.ipv6_pin),
        kernel: &node.kernel,
        last_seen,
        last_seen_ago: if last_seen > 0 { Some((now.timestamp() - last_seen).max(0)) } else { None },
        mem_total: live_cap("mem_total", node.mem_total),
        metrics: agent.and_then(|a| a.metrics.as_ref()).map(|report| MetricsView {
            report,
            traffic,
            full,
            strip_hardware: false,
        }),
        month_rx: traffic.month_rx,
        month_start: &traffic.month_start,
        month_tx: traffic.month_tx,
        month_used: traffic.month_used(&node.traffic_mode),
        mute_until: node.mute_until,
        name: &node.name,
        net_diag,
        notify: if full { Some(node.notify) } else { None },
        online,
        os: &node.os,
        price: node.price,
        probe_extra: if full { Some(node.probe_extra) } else { None },
        public: node.public,
        public_remark: &node.public_remark,
        rbl_hits: crate::netdiag::parse_rbl_hits(&node.rbl_hits),
        remark: gated(&node.remark),
        sla_30d: sla.0,
        sort: node.sort,
        swap_total: live_cap("swap_total", node.swap_total),
        total_rx: traffic.total_rx,
        total_tx: traffic.total_tx,
        traffic_base: node.traffic_base,
        traffic_limit: node.traffic_limit,
        traffic_mode: &node.traffic_mode,
        traffic_reset_day: node.traffic_reset_day,
        traffic_reset_time: if full { Some(node.traffic_reset_time) } else { None },
        uptime_bars: sla.1,
        virt: &node.virt,
        watch_targets: gated(&node.watch_targets),
    }
}

pub(crate) fn cached_sla(app: &App, now: DateTime<Utc>, hub_zone: &Zone) -> HashMap<i64, db::NodeSla> {
    static REBUILD_LOCK: Mutex<()> = Mutex::new(());
    let now_sec = now.timestamp();
    if let Ok(cache) = app.sla_cache.read() {
        if cache.at_sec != 0 && (0..60).contains(&(now_sec - cache.at_sec)) {
            return cache.by_node.clone();
        }
    }
    let _guard = lock_sync(&REBUILD_LOCK);
    if let Ok(cache) = app.sla_cache.read() {
        if cache.at_sec != 0 && (0..60).contains(&(now_sec - cache.at_sec)) {
            return cache.by_node.clone();
        }
    }
    let fresh = app.db.sla_summary(now, hub_zone).unwrap_or_default();
    if let Ok(mut cache) = app.sla_cache.write() {
        cache.at_sec = now_sec;
        cache.by_node = fresh.clone();
    }
    fresh
}

fn cached_diag(app: &App, now_sec: i64) -> HashMap<i64, db::ProbeDiagSummary> {
    static DIAG_LOCK: Mutex<()> = Mutex::new(());
    if let Ok(cache) = app.sla_cache.read() {
        if cache.diag_at_sec != 0 && (0..15).contains(&(now_sec - cache.diag_at_sec)) {
            return cache.diag_by_node.clone();
        }
    }
    let _guard = lock_sync(&DIAG_LOCK);
    if let Ok(cache) = app.sla_cache.read() {
        if cache.diag_at_sec != 0 && (0..15).contains(&(now_sec - cache.diag_at_sec)) {
            return cache.diag_by_node.clone();
        }
    }
    let fresh = app.db.probe_diag_summary(now_sec).unwrap_or_default();
    if let Ok(mut cache) = app.sla_cache.write() {
        cache.diag_at_sec = now_sec;
        cache.diag_by_node = fresh.clone();
    }
    fresh
}

fn render_filtered_views<T>(
    app: &App,
    full: bool,
    keep: impl Fn(&Node) -> bool,
    visit: impl FnOnce(&[NodeView<'_>]) -> T,
) -> anyhow::Result<T> {
    let nodes = app.db.nodes()?;
    let traffic_map = app.db.all_traffic();
    let hub_zone = app.db.hub_zone();
    let now = Utc::now();
    let sla_map = cached_sla(app, now, &hub_zone);
    let diag_map = cached_diag(app, now.timestamp());
    let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
    let zero_traffic = Traffic::default();
    let views: Vec<_> = nodes
        .iter()
        .filter(|n| keep(n))
        .map(|n| {
            build_node_view(
                n,
                agents.get(&n.id),
                traffic_map.get(&n.id).unwrap_or(&zero_traffic),
                sla_map.get(&n.id).copied().unwrap_or((None, None)),
                full,
                now,
                &hub_zone,
                diag_map.get(&n.id).copied(),
            )
        })
        .collect();
    Ok(visit(&views))
}

pub(crate) fn with_visible_nodes<T>(
    app: &App,
    full: bool,
    visit: impl FnOnce(&[NodeView<'_>]) -> T,
) -> anyhow::Result<T> {
    render_filtered_views(app, full, |n| full || n.public, visit)
}

pub(crate) fn with_scoped_nodes<T>(
    app: &App,
    meta: &SessionMeta,
    visit: impl FnOnce(&[NodeView<'_>]) -> T,
) -> anyhow::Result<T> {
    render_filtered_views(app, false, |n| meta.allows_group(&n.group), visit)
}

pub(crate) fn read_snapshot(app: &App) -> RwLockReadGuard<'_, [Frame; 2]> {
    match app.snapshot.try_read() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => {
            let acquire = || app.snapshot.read().unwrap_or_else(|e| e.into_inner());
            match tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor()) {
                Ok(tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(acquire),
                _ => acquire(),
            }
        }
    }
}

pub(crate) fn write_snapshot(app: &App) -> RwLockWriteGuard<'_, [Frame; 2]> {
    match app.snapshot.try_write() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => {
            let acquire = || app.snapshot.write().unwrap_or_else(|e| e.into_inner());
            match tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor()) {
                Ok(tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(acquire),
                _ => acquire(),
            }
        }
    }
}

pub(crate) fn invalidate_snapshot(app: &App) {
    SNAPSHOT_GEN.fetch_add(1, Ordering::AcqRel);
    if let Ok(mut scoped) = app.scoped_frames.write() {
        scoped.clear();
    }
    for slot in write_snapshot(app).iter_mut() {
        slot.at = 0;
        slot.delta = None;
    }
    if let Ok(mut sla) = app.sla_cache.write() {
        sla.at_sec = 0;
        sla.diag_at_sec = 0;
    }
}

pub(crate) fn scoped_cache_key(meta: &SessionMeta) -> String {
    let mut parts: Vec<String> = meta
        .allowed_groups
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    parts.sort_unstable();
    parts.dedup();
    parts.join(",")
}

fn gzip_bytes(raw: &[u8]) -> Option<Bytes> {
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(raw).ok()?;
    enc.finish().ok().map(Into::into)
}

pub(crate) fn scoped_snapshot(app: &App, meta: &SessionMeta, want_gzip: bool) -> Frame {
    #[derive(Serialize)]
    struct Envelope<'a, 'b> {
        admin: bool,
        nodes: &'a [NodeView<'b>],
    }

    let cache_key = scoped_cache_key(meta);
    let now_ms = Utc::now().timestamp_millis();
    let is_fresh = |frame: &Frame| now_ms >= frame.at && now_ms - frame.at < SNAPSHOT_TTL_MS;

    {
        let map = app.scoped_frames.read().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = map.get(&cache_key).filter(|f| is_fresh(f) && (!want_gzip || f.gzip.is_some())) {
            return hit.clone();
        }
    }

    let mut map = app.scoped_frames.write().unwrap_or_else(|e| e.into_inner());
    if map.len() >= 64 && !map.contains_key(&cache_key) {
        map.retain(|_, f| is_fresh(f));
        if map.len() >= 64 {
            map.clear();
        }
    }
    let slot = map.entry(cache_key).or_default();
    if !is_fresh(slot) || slot.json.is_empty() {
        let rendered = with_scoped_nodes(app, meta, |views| {
            serde_json::to_string(&Envelope { admin: false, nodes: views }).unwrap_or_default()
        })
        .unwrap_or_else(|_| r#"{"admin":false,"nodes":[]}"#.to_owned());
        *slot = Frame {
            at: now_ms,
            json: rendered.into(),
            gzip: None,
            delta: None,
        };
    }
    if want_gzip && slot.gzip.is_none() {
        slot.gzip = gzip_bytes(slot.json.as_bytes());
    }
    slot.clone()
}

fn ensure_fresh_frame<T>(app: &App, full: bool, want_gzip: bool, project: impl FnOnce(&Frame) -> T) -> T {
    static BUILD_LOCKS: [Mutex<()>; 2] = [Mutex::new(()), Mutex::new(())];
    let idx = usize::from(full);
    let now_ms = Utc::now().timestamp_millis();
    {
        let cache = read_snapshot(app);
        let frame = &cache[idx];
        let fresh = (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(frame.at));
        if fresh && (!want_gzip || frame.gzip.is_some()) {
            return project(frame);
        }
    }
    let _build_guard = lock_sync(&BUILD_LOCKS[idx]);
    let mut resolved: Option<Frame> = None;
    for attempt in 0..2 {
        let gen_mark = SNAPSHOT_GEN.load(Ordering::Acquire);
        let now_ms = Utc::now().timestamp_millis();
        let reuse_json = {
            let cache = read_snapshot(app);
            let frame = &cache[idx];
            let fresh = (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(frame.at));
            if fresh && (!want_gzip || frame.gzip.is_some()) {
                resolved = Some(frame.clone());
                break;
            }
            if fresh { Some(frame.json.clone()) } else { None }
        };
        let rebuilt = reuse_json.is_none();
        let json: Utf8Bytes = match reuse_json {
            Some(existing) => existing,
            None => {
                #[derive(Serialize)]
                struct Envelope<'a, 'b> {
                    admin: bool,
                    nodes: &'a [NodeView<'b>],
                }
                let encode = |views: &[NodeView<'_>]| {
                    serde_json::to_string(&Envelope { admin: full, nodes: views })
                };
                with_visible_nodes(app, full, encode)
                    .unwrap_or_else(|_| encode(&[]))
                    .unwrap_or_default()
                    .into()
            }
        };
        let gzip = if want_gzip { gzip_bytes(json.as_bytes()) } else { None };
        let mut cache = write_snapshot(app);
        if SNAPSHOT_GEN.load(Ordering::Acquire) == gen_mark {
            let slot = &mut cache[idx];
            if rebuilt {
                slot.at = now_ms;
                slot.json = json;
                slot.gzip = gzip;
            } else if gzip.is_some() {
                slot.gzip = gzip;
            }
            resolved = Some(slot.clone());
            break;
        }
        drop(cache);
        if attempt == 1 {
            resolved = Some(Frame { at: 0, json, gzip, delta: None });
        }
    }
    project(&resolved.unwrap_or_default())
}

pub(crate) fn live_snapshot(app: &App, full: bool) -> Utf8Bytes {
    ensure_fresh_frame(app, full, false, |f| f.json.clone())
}

pub(crate) fn live_gzip_for(app: &App, full: bool) -> Bytes {
    ensure_fresh_frame(app, full, true, |f| f.gzip.clone().unwrap_or_default())
}

pub async fn me(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    let authed_now = viewer.is_some();
    let (role, username, allowed_groups) = match &viewer {
        Some(ViewerUser(meta)) => (meta.role.clone(), meta.username.clone(), meta.allowed_groups_list()),
        None => (String::new(), String::new(), Vec::new()),
    };
    let github = crate::auth::github_enabled(&app);
    let payload = Json(json!({
        "authed": authed_now,
        "role": role,
        "username": username,
        "allowed_groups": allowed_groups,
        "github": github,
        "github_enabled": github,
        "totp_enabled": crate::auth::totp_enabled(&app),
        "passkey_enabled": app.db.has_passkeys(),
        "oidc_enabled": crate::auth::oidc_enabled(&app),
        "oidc_name": crate::auth::oidc_name(&app),
        "site_name": app.db.get("site_name").unwrap_or_else(|| "RustProbe".to_owned()),
        "public_page": app.public_page(),
        "history_days": app.db.retention_days(),
        "site": app.site,
    }));
    if authed_now { payload.into_response() } else { with_public_cors(payload) }
}

pub async fn nodes(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if let Some(ViewerUser(meta)) = &viewer {
        if meta.role != "admin" {
            return (
                [
                    (header::CONTENT_TYPE, "application/json"),
                    (header::CACHE_CONTROL, "no-store, no-transform"),
                ],
                Bytes::from(scoped_snapshot(&app, meta, false).json),
            )
                .into_response();
        }
    }
    let full = viewer.is_some();
    if !full && !app.public_page() {
        return with_public_cors(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    if !full && accepts(&headers, "gzip") {
        return with_public_cors((
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CONTENT_ENCODING, "gzip"),
                (header::VARY, "accept-encoding"),
            ],
            live_gzip_for(&app, false),
        ));
    }
    let mut resp = (
        [(header::CONTENT_TYPE, "application/json")],
        Bytes::from(live_snapshot(&app, full)),
    )
        .into_response();
    if full {
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store, no-transform"));
        resp
    } else {
        with_public_cors(resp)
    }
}

#[derive(Deserialize)]
pub struct Window {
    #[serde(default = "default_history_hours")]
    hours: i64,
    points: Option<i64>,
    series: Option<String>,
}

fn default_history_hours() -> i64 {
    6
}

fn compute_span(hours: i64, points: Option<i64>, now: i64) -> db::Span {
    const MAX_SAMPLES: i64 = 1_440;
    let budget = points.unwrap_or(MAX_SAMPLES).clamp(60, MAX_SAMPLES);
    let hourly = hours > db::DETAIL_DAYS * 24;
    let unit = if hourly { 3_600 } else { 60 };
    let total_units = hours * 3_600 / unit;
    let step = unit * ((total_units + budget - 1) / budget).max(1);
    db::Span {
        since: (now - hours * 3_600).div_euclid(step) * step,
        step,
        hourly,
    }
}

pub async fn metrics(
    State(app): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Query(window): Query<Window>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if !can_read_node(&app, viewer.as_ref(), id) {
        return with_public_cors(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let is_authed = viewer.is_some();
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return with_public_cors(answer(StatusCode::SERVICE_UNAVAILABLE, "查询历史的请求太多，稍后再试"));
    };
    let hours = window.hours.clamp(1, app.db.retention_days() * 24);
    let span = compute_span(hours, window.points, Utc::now().timestamp());
    let include_metrics = window.series.as_deref().is_none_or(|s| s == "metrics");
    let include_ping = window.series.as_deref().is_none_or(|s| s == "ping");

    let task = tokio::task::spawn_blocking(move || {
        let probes = if include_ping {
            app.db.ping_task_names(id).unwrap_or_else(|_| json!({}))
        } else {
            json!({})
        };
        let probe_meta = if include_ping {
            app.db.ping_task_meta(id).unwrap_or_else(|_| json!({}))
        } else {
            json!({})
        };
        let metrics_rows = if include_metrics { app.db.metrics(id, span)? } else { Vec::new() };
        let (ping_rows, loss) = if include_ping {
            app.db.ping_records(id, span)?
        } else {
            (Vec::new(), json!({}))
        };
        anyhow::Ok(json!({
            "metrics": metrics_rows,
            "ping": ping_rows,
            "probes": probes,
            "probe_meta": probe_meta,
            "loss": loss,
            "step": span.step,
        }))
    })
    .await;

    let resp = match task.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(payload) => Json(payload).into_response(),
        Err(err) => fail(err),
    };
    if is_authed { resp } else { with_public_cors(resp) }
}

#[derive(Deserialize)]
pub struct MatrixWindow {
    #[serde(default = "default_matrix_hours")]
    hours: i64,
}

fn default_matrix_hours() -> i64 {
    24
}

pub async fn latency_matrix(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(window): Query<MatrixWindow>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return with_public_cors(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return with_public_cors(answer(StatusCode::SERVICE_UNAVAILABLE, "查询历史的请求太多，稍后再试"));
    };
    let hours = window.hours.clamp(1, app.db.retention_days() * 24);
    let now_ts = Utc::now().timestamp();

    let task = tokio::task::spawn_blocking(move || match viewer {
        Some(ViewerUser(meta)) if meta.role == "admin" => app.db.latency_matrix(hours, true, now_ts),
        Some(ViewerUser(meta)) => {
            let allowed: HashSet<i64> = app
                .db
                .nodes()?
                .into_iter()
                .filter(|n| meta.allows_group(&n.group))
                .map(|n| n.id)
                .collect();
            app.db.latency_matrix_filtered(hours, false, now_ts, Some(&allowed))
        }
        None => app.db.latency_matrix(hours, false, now_ts),
    })
    .await;

    let resp = match task.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(payload) => Json(payload).into_response(),
        Err(err) => fail(err),
    };
    with_public_cors(resp)
}

#[derive(Deserialize)]
pub struct FocusProbesQuery {
    #[serde(default = "default_focus_limit")]
    limit: usize,
}

fn default_focus_limit() -> usize {
    24
}

pub async fn focus_probes(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<FocusProbesQuery>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return with_public_cors(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let is_authed = viewer.is_some();
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return with_public_cors(answer(StatusCode::SERVICE_UNAVAILABLE, "查询历史的请求太多，稍后再试"));
    };
    let limit = query.limit.clamp(12, 60);

    let task = tokio::task::spawn_blocking(move || match viewer {
        Some(ViewerUser(meta)) if meta.role == "admin" => app.db.focus_probes(true, limit, None),
        Some(ViewerUser(meta)) => {
            let allowed: HashSet<i64> = app
                .db
                .nodes()?
                .into_iter()
                .filter(|n| meta.allows_group(&n.group))
                .map(|n| n.id)
                .collect();
            app.db.focus_probes(false, limit, Some(&allowed))
        }
        None => app.db.focus_probes(false, limit, None),
    })
    .await;

    let resp = match task.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(payload) => Json(payload).into_response(),
        Err(err) => fail(err),
    };
    if is_authed { resp } else { with_public_cors(resp) }
}

const FX_LIVE_TTL_SECS: i64 = 12 * 3_600;
const FX_FALLBACK_TTL_SECS: i64 = 600;
const FX_CODES: [&str; 6] = ["USD", "CNY", "EUR", "HKD", "JPY", "GBP"];

fn static_fx_rates() -> HashMap<String, f64> {
    HashMap::from([
        ("USD".to_owned(), 1.0),
        ("CNY".to_owned(), 7.25),
        ("EUR".to_owned(), 0.92),
        ("HKD".to_owned(), 7.78),
        ("JPY".to_owned(), 154.0),
        ("GBP".to_owned(), 0.79),
    ])
}

fn parse_fx_rates(node: Option<&Value>) -> Option<HashMap<String, f64>> {
    let map = node?.as_object()?;
    let mut rates = HashMap::with_capacity(FX_CODES.len());
    for code in FX_CODES {
        let rate = map.get(code).and_then(Value::as_f64)?;
        if !rate.is_finite() || rate <= 0.0 {
            return None;
        }
        rates.insert(code.to_owned(), rate);
    }
    Some(rates)
}

fn fx_response(updated_at: i64, source: &str, rates: &HashMap<String, f64>) -> Response {
    with_public_cors(Json(json!({
        "base": "USD",
        "updated_at": updated_at,
        "source": source,
        "rates": rates,
    })))
}

async fn fetch_upstream_fx(app: &App) -> Option<HashMap<String, f64>> {
    if cfg!(test) {
        return None;
    }
    const MAX_BODY: usize = 64 * 1024;
    let mut resp = app
        .http
        .get("https://open.er-api.com/v6/latest/USD")
        .timeout(std::time::Duration::from_secs(4))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if resp.content_length().is_some_and(|n| n as usize > MAX_BODY) {
        return None;
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if buf.len().saturating_add(chunk.len()) > MAX_BODY {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    let parsed: Value = serde_json::from_slice(&buf).ok()?;
    parse_fx_rates(parsed.get("rates"))
}

pub async fn fx_rates(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return with_public_cors(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let check_cache = |now_ts: i64| -> Option<Response> {
        let guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
        let valid = !guard.rates.is_empty()
            && ((guard.source == "live" && now_ts.saturating_sub(guard.fetched_at) < FX_LIVE_TTL_SECS)
                || (guard.source != "live" && now_ts < guard.next_retry_at));
        if valid {
            Some(fx_response(guard.fetched_at, &guard.source, &guard.rates))
        } else {
            None
        }
    };

    let now_ts = Utc::now().timestamp();
    if let Some(hit) = check_cache(now_ts) {
        return hit;
    }

    let _singleflight = app.fx_fetch_lock.lock().await;
    let now_ts = Utc::now().timestamp();
    if let Some(hit) = check_cache(now_ts) {
        return hit;
    }

    if let Some(saved) = app
        .db
        .get("fx_rates_json")
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        let updated_at = saved.get("updated_at").and_then(Value::as_i64).unwrap_or(0);
        if now_ts.saturating_sub(updated_at) < FX_LIVE_TTL_SECS {
            if let Some(rates) = parse_fx_rates(saved.get("rates")) {
                let source = saved.get("source").and_then(Value::as_str).unwrap_or("live").to_owned();
                let mut guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
                guard.fetched_at = updated_at;
                guard.next_retry_at = updated_at.saturating_add(FX_LIVE_TTL_SECS);
                guard.source = source.clone();
                guard.rates = rates.clone();
                return fx_response(updated_at, &source, &rates);
            }
        }
    }

    if let Some(rates) = fetch_upstream_fx(&app).await {
        let payload = json!({
            "base": "USD",
            "updated_at": now_ts,
            "source": "live",
            "rates": rates,
        });
        let _ = app.db.set("fx_rates_json", &payload.to_string());
        let mut guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
        guard.fetched_at = now_ts;
        guard.next_retry_at = now_ts.saturating_add(FX_LIVE_TTL_SECS);
        guard.source = "live".to_owned();
        guard.rates = rates;
        return with_public_cors(Json(payload));
    }

    let rates = static_fx_rates();
    let mut guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
    guard.fetched_at = now_ts;
    guard.next_retry_at = now_ts.saturating_add(FX_FALLBACK_TTL_SECS);
    guard.source = "fallback".to_owned();
    guard.rates = rates.clone();
    fx_response(now_ts, "fallback", &rates)
}
