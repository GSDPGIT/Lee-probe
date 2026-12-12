//! Live browser WebSocket streaming (full snapshot and incremental delta protocol).

use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::guard::{answer, is_foreign_origin, lock_sync, with_public_cors};
use super::views::{
    live_gzip_for, live_snapshot, read_snapshot, scoped_cache_key, scoped_snapshot, with_scoped_nodes,
    with_visible_nodes, write_snapshot, Address, NodeView, SNAPSHOT_GEN, SNAPSHOT_TTL_MS,
};
use crate::agent_ws;
use crate::auth::current_session;
use crate::db::{self, IncidentRow, SessionMeta};
use crate::{App, Shared};

pub const SOCKET_BUFFER: usize = 4 * 1024;
pub const MAX_FRAME: usize = 64 * 1024;

const PUBLIC_LIMIT: usize = 1_000;
const AUTH_LIMIT: usize = 128;
const PER_ACCOUNT_LIMIT: usize = 8;
const SEND_LIMIT: Duration = Duration::from_secs(10);

static PUBLIC_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(PUBLIC_LIMIT);
static AUTH_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(AUTH_LIMIT);

#[derive(Deserialize, Default)]
pub struct Stream {
    gzip: Option<String>,
    delta: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
enum Audience {
    Public,
    Admin,
    Scoped(SessionMeta),
}

fn user_stream_counts() -> &'static Mutex<HashMap<i64, usize>> {
    static MAP: OnceLock<Mutex<HashMap<i64, usize>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

struct StreamPermit {
    _permit: tokio::sync::SemaphorePermit<'static>,
    user_id: Option<i64>,
}

impl Drop for StreamPermit {
    fn drop(&mut self) {
        if let Some(uid) = self.user_id {
            let mut counts = db::lock(user_stream_counts());
            if let Some(n) = counts.get_mut(&uid) {
                *n = n.saturating_sub(1);
                if *n == 0 {
                    counts.remove(&uid);
                }
            }
        }
    }
}

fn acquire_stream_slot(user_id: Option<i64>) -> Result<StreamPermit, ()> {
    let gate = if user_id.is_some() { &AUTH_GATE } else { &PUBLIC_GATE };
    let permit = gate.try_acquire().map_err(|_| ())?;
    if let Some(uid) = user_id {
        let mut counts = db::lock(user_stream_counts());
        let entry = counts.entry(uid).or_default();
        if *entry >= PER_ACCOUNT_LIMIT {
            return Err(());
        }
        *entry += 1;
    }
    Ok(StreamPermit { _permit: permit, user_id })
}

fn resolve_stream_session(app: &App, headers: &HeaderMap) -> Option<Option<String>> {
    let session = current_session(headers)
        .filter(|_| !is_foreign_origin(headers))
        .filter(|hash| app.db.session_valid(hash));
    if session.is_some() || app.public_page() {
        Some(session)
    } else {
        None
    }
}

fn resolve_audience(app: &App, session: Option<&str>) -> Option<Audience> {
    match session {
        Some(hash) => {
            let meta = app.db.session_meta(hash)?;
            if meta.role == "admin" {
                Some(Audience::Admin)
            } else {
                Some(Audience::Scoped(meta))
            }
        }
        None => {
            if app.public_page() {
                Some(Audience::Public)
            } else {
                None
            }
        }
    }
}

pub async fn live_ws(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<Stream>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let Some(session) = resolve_stream_session(&app, &headers) else {
        return with_public_cors(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    };
    let user_id = match session.as_deref() {
        Some(hash) => match app.db.session_meta(hash) {
            Some(meta) => Some(meta.user_id),
            None => return answer(StatusCode::UNAUTHORIZED, "需要登录后查看"),
        },
        None => None,
    };
    let Ok(slot) = acquire_stream_slot(user_id) else {
        return with_public_cors(answer(StatusCode::SERVICE_UNAVAILABLE, "同时在线的访客太多，请稍后再试"));
    };
    let is_public = session.is_none();
    let want_gzip = query.gzip.is_some();
    let want_delta = query
        .delta
        .as_deref()
        .is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"));

    let resp = upgrade
        .read_buffer_size(SOCKET_BUFFER)
        .max_message_size(MAX_FRAME)
        .on_upgrade(move |socket| async move {
            let _hold = slot;
            if want_delta {
                run_delta_stream(app, socket, session, want_gzip).await;
            } else {
                run_snapshot_stream(app, socket, session, want_gzip).await;
            }
        });
    if is_public { with_public_cors(resp) } else { resp }
}

fn subscribe_ticks(app: &Shared) -> tokio::sync::watch::Receiver<u64> {
    let rx = app.live_tick.subscribe();
    if app
        .live_running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        let hub = app.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(2));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if hub.live_tick.receiver_count() == 0 {
                    hub.live_running.store(false, Ordering::Release);
                    if hub.live_tick.receiver_count() == 0 {
                        break;
                    }
                    if hub
                        .live_running
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_err()
                    {
                        break;
                    }
                }
                hub.live_tick.send_modify(|seq| *seq = seq.wrapping_add(1));
            }
        });
    }
    rx
}

async fn wait_next_tick(
    rx: &mut tokio::sync::watch::Receiver<u64>,
    socket: &mut WebSocket,
) -> bool {
    loop {
        tokio::select! {
            changed = rx.changed() => return changed.is_ok(),
            msg = socket.recv() => match msg {
                Some(Ok(Message::Close(_)) | Err(_)) | None => return false,
                Some(Ok(_)) => continue,
            },
        }
    }
}

async fn run_snapshot_stream(app: Shared, mut socket: WebSocket, session: Option<String>, gzip: bool) {
    let mut rx = subscribe_ticks(&app);
    let mut initial = true;
    loop {
        if initial {
            initial = false;
        } else if !wait_next_tick(&mut rx, &mut socket).await {
            break;
        }
        let Some(audience) = resolve_audience(&app, session.as_deref()) else {
            break;
        };
        let msg = match audience {
            Audience::Public => {
                if gzip {
                    Message::Binary(live_gzip_for(&app, false))
                } else {
                    Message::Text(live_snapshot(&app, false))
                }
            }
            Audience::Admin => {
                if gzip {
                    Message::Binary(live_gzip_for(&app, true))
                } else {
                    Message::Text(live_snapshot(&app, true))
                }
            }
            Audience::Scoped(meta) => {
                let frame = scoped_snapshot(&app, &meta, gzip);
                if let Some(packed) = frame.gzip.filter(|_| gzip) {
                    Message::Binary(packed)
                } else {
                    Message::Text(frame.json)
                }
            }
        };
        if !matches!(tokio::time::timeout(SEND_LIMIT, socket.send(msg)).await, Ok(Ok(()))) {
            break;
        }
    }
}

struct Fnv64(u64);

impl Default for Fnv64 {
    fn default() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }
}

impl Write for Fnv64 {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        for &byte in data {
            self.0 ^= u64::from(byte);
            self.0 = self.0.wrapping_mul(0x0100_0000_01b3);
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(Serialize, Default)]
struct FastMetrics<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_used: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mem_used: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_rx: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_tx: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    procs: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    swap_used: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tcp: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temp: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    udp: Option<&'a serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    uptime: Option<&'a serde_json::Number>,
}

impl<'a> FastMetrics<'a> {
    fn extract(report: &'a agent_ws::Report) -> Self {
        Self {
            cpu: report.figure("cpu"),
            disk_used: report.figure("disk_used"),
            mem_used: report.figure("mem_used"),
            net_rx: report.figure("net_rx"),
            net_tx: report.figure("net_tx"),
            procs: report.figure("procs"),
            swap_used: report.figure("swap_used"),
            tcp: report.figure("tcp"),
            temp: report.figure("temp"),
            udp: report.figure("udp"),
            uptime: report.figure("uptime"),
        }
    }
}

#[derive(Serialize)]
struct SlowMetrics<'a> {
    iface: Option<&'a str>,
    load: Option<&'a [serde_json::Number; 3]>,
    disks: Option<&'a [agent_ws::DiskMount]>,
    containers: Option<&'a [agent_ws::ContainerInfo]>,
    containers_running: Option<&'a serde_json::Number>,
    containers_total: Option<&'a serde_json::Number>,
    cpu_iowait: Option<&'a serde_json::Number>,
    cpu_steal: Option<&'a serde_json::Number>,
    disk_read: Option<&'a serde_json::Number>,
    disk_write: Option<&'a serde_json::Number>,
    gpus: Option<&'a [agent_ws::GpuInfo]>,
    mem_cached: Option<&'a serde_json::Number>,
    oom_kills: Option<&'a serde_json::Number>,
    pve: Option<&'a agent_ws::PveInfo>,
    routes: Option<&'a [agent_ws::RouteInfo]>,
    services: Option<&'a [agent_ws::ServiceStatus]>,
    smart: Option<&'a [agent_ws::SmartInfo]>,
    ssh_failed: Option<&'a serde_json::Number>,
    ssh_status: Option<&'a str>,
    unlocks: Option<&'a [agent_ws::UnlockInfo]>,
    ups: Option<&'a agent_ws::UpsInfo>,
    zfs: Option<&'a [agent_ws::ZfsPool]>,
}

fn hash_node_tiers(view: &NodeView<'_>) -> (u64, u64) {
    #[derive(Serialize)]
    struct SlowKey<'a, 'b> {
        addresses: &'a Option<Vec<Address<'b>>>,
        agent_version: &'b str,
        arch: &'b str,
        billing_cycle: &'b str,
        billing_timezone: Option<&'b str>,
        country: &'b str,
        country_auto: Option<&'b str>,
        country_pin: Option<&'b str>,
        cpu_cores: i64,
        cpu_name: &'b str,
        currency: &'b str,
        disk_total: i64,
        expires_at: Option<&'b str>,
        expires_in: Option<i64>,
        group: &'b str,
        hostname: Option<&'b str>,
        id: i64,
        interval: Option<Option<u64>>,
        ip: Option<&'b str>,
        ip_rir_country: &'b str,
        ipv4: Option<&'b str>,
        ipv4_auto: Option<&'b str>,
        ipv4_pin: Option<&'b str>,
        ipv6: Option<&'b str>,
        ipv6_auto: Option<&'b str>,
        ipv6_pin: Option<&'b str>,
        kernel: &'b str,
        mem_total: i64,
        month_start: &'b str,
        mute_until: i64,
        name: &'b str,
        net_diag: &'b str,
        notify: Option<bool>,
        online: bool,
        os: &'b str,
        price: f64,
        probe_extra: Option<i64>,
        public: bool,
        public_remark: &'b str,
        rbl_hits: &'a [String],
        remark: Option<&'b str>,
        sla_30d: Option<f64>,
        sort: i64,
        swap_total: i64,
        traffic_base: u32,
        traffic_limit: i64,
        traffic_mode: &'b str,
        traffic_reset_day: u32,
        traffic_reset_time: Option<u32>,
        uptime_bars: Option<[u8; 30]>,
        virt: &'b str,
        watch_targets: Option<&'b str>,
        slow_metrics: Option<SlowMetrics<'b>>,
    }

    #[derive(Serialize)]
    struct FastKey<'a> {
        online: bool,
        last_seen: i64,
        mute_until: i64,
        day_rx: i64,
        day_tx: i64,
        month_rx: i64,
        month_tx: i64,
        month_used: i64,
        total_rx: i64,
        total_tx: i64,
        fast: Option<FastMetrics<'a>>,
    }

    let slow_metrics = view.metrics.as_ref().map(|mv| {
        let r = mv.report;
        SlowMetrics {
            iface: if mv.full { r.iface() } else { None },
            load: r.load(),
            disks: r.disks(),
            containers: r.containers(),
            containers_running: r.figure("containers_running"),
            containers_total: r.figure("containers_total"),
            cpu_iowait: r.figure("cpu_iowait"),
            cpu_steal: r.figure("cpu_steal"),
            disk_read: r.figure("disk_read"),
            disk_write: r.figure("disk_write"),
            gpus: r.gpus(),
            mem_cached: r.figure("mem_cached"),
            oom_kills: r.figure("oom_kills"),
            pve: r.pve(),
            routes: r.routes(),
            services: r.services(),
            smart: r.smart(),
            ssh_failed: r.figure("ssh_failed"),
            ssh_status: if mv.full { r.ssh_status() } else { None },
            unlocks: r.unlocks(),
            ups: r.ups(),
            zfs: r.zfs(),
        }
    });

    let mut slow_hash = Fnv64::default();
    let _ = serde_json::to_writer(
        &mut slow_hash,
        &SlowKey {
            addresses: &view.addresses,
            agent_version: view.agent_version,
            arch: view.arch,
            billing_cycle: view.billing_cycle,
            billing_timezone: view.billing_timezone,
            country: view.country,
            country_auto: view.country_auto,
            country_pin: view.country_pin,
            cpu_cores: view.cpu_cores,
            cpu_name: view.cpu_name,
            currency: view.currency,
            disk_total: view.disk_total,
            expires_at: view.expires_at,
            expires_in: view.expires_in,
            group: view.group,
            hostname: view.hostname,
            id: view.id,
            interval: view.interval,
            ip: view.ip,
            ip_rir_country: view.ip_rir_country,
            ipv4: view.ipv4,
            ipv4_auto: view.ipv4_auto,
            ipv4_pin: view.ipv4_pin,
            ipv6: view.ipv6,
            ipv6_auto: view.ipv6_auto,
            ipv6_pin: view.ipv6_pin,
            kernel: view.kernel,
            mem_total: view.mem_total,
            month_start: view.month_start,
            mute_until: view.mute_until,
            name: view.name,
            net_diag: view.net_diag,
            notify: view.notify,
            online: view.online,
            os: view.os,
            price: view.price,
            probe_extra: view.probe_extra,
            public: view.public,
            public_remark: view.public_remark,
            rbl_hits: &view.rbl_hits,
            remark: view.remark,
            sla_30d: view.sla_30d,
            sort: view.sort,
            swap_total: view.swap_total,
            traffic_base: view.traffic_base,
            traffic_limit: view.traffic_limit,
            traffic_mode: view.traffic_mode,
            traffic_reset_day: view.traffic_reset_day,
            traffic_reset_time: view.traffic_reset_time,
            uptime_bars: view.uptime_bars,
            virt: view.virt,
            watch_targets: view.watch_targets,
            slow_metrics,
        },
    );

    let mut fast_hash = Fnv64::default();
    let _ = serde_json::to_writer(
        &mut fast_hash,
        &FastKey {
            online: view.online,
            last_seen: view.last_seen,
            mute_until: view.mute_until,
            day_rx: view.day_rx,
            day_tx: view.day_tx,
            month_rx: view.month_rx,
            month_tx: view.month_tx,
            month_used: view.month_used,
            total_rx: view.total_rx,
            total_tx: view.total_tx,
            fast: view.metrics.as_ref().map(|mv| FastMetrics::extract(mv.report)),
        },
    );

    (slow_hash.0, fast_hash.0)
}

#[derive(Default)]
pub(crate) struct DeltaState {
    initialized: bool,
    nodes: HashMap<i64, (u64, u64)>,
    incidents_hash: u64,
}

struct DeltaNodeEntry {
    id: i64,
    slow_h: u64,
    fast_h: u64,
    online: bool,
    last_seen: i64,
    last_seen_ago: Option<i64>,
    mute_until: i64,
    day_rx: i64,
    day_tx: i64,
    month_rx: i64,
    month_tx: i64,
    month_used: i64,
    total_rx: i64,
    total_tx: i64,
    fast_raw: Option<Box<RawValue>>,
    node_raw: Option<Box<RawValue>>,
}

pub(crate) struct DeltaSnapshot {
    at_ms: i64,
    ts: i64,
    admin: bool,
    inc_hash: u64,
    incidents_raw: Option<Box<RawValue>>,
    snapshot_json: String,
    nodes: Vec<DeltaNodeEntry>,
}

fn compile_delta_snapshot(
    views: &[NodeView<'_>],
    incidents: &[IncidentRow],
    inc_hash: u64,
    incidents_raw: Option<Box<RawValue>>,
    now_ms: i64,
    now_ts: i64,
    admin: bool,
) -> Arc<DeltaSnapshot> {
    #[derive(Serialize)]
    struct SnapshotEnvelope<'a, 'b> {
        #[serde(rename = "type")]
        kind: &'static str,
        admin: bool,
        nodes: &'a [NodeView<'b>],
        incidents: &'a [IncidentRow],
    }

    let snapshot_json = serde_json::to_string(&SnapshotEnvelope {
        kind: "snapshot",
        admin,
        nodes: views,
        incidents,
    })
    .unwrap_or_default();

    let entries = views
        .iter()
        .map(|v| {
            let (slow_h, fast_h) = hash_node_tiers(v);
            let fast_raw = v
                .metrics
                .as_ref()
                .and_then(|mv| serde_json::value::to_raw_value(&FastMetrics::extract(mv.report)).ok());
            let node_raw = serde_json::value::to_raw_value(v).ok();
            DeltaNodeEntry {
                id: v.id,
                slow_h,
                fast_h,
                online: v.online,
                last_seen: v.last_seen,
                last_seen_ago: v.last_seen_ago,
                mute_until: v.mute_until,
                day_rx: v.day_rx,
                day_tx: v.day_tx,
                month_rx: v.month_rx,
                month_tx: v.month_tx,
                month_used: v.month_used,
                total_rx: v.total_rx,
                total_tx: v.total_tx,
                fast_raw,
                node_raw,
            }
        })
        .collect();

    Arc::new(DeltaSnapshot {
        at_ms: now_ms,
        ts: now_ts,
        admin,
        inc_hash,
        incidents_raw,
        snapshot_json,
        nodes: entries,
    })
}

fn empty_delta(now_ms: i64, now_ts: i64, admin: bool, inc_hash: u64) -> Arc<DeltaSnapshot> {
    Arc::new(DeltaSnapshot {
        at_ms: now_ms,
        ts: now_ts,
        admin,
        inc_hash,
        incidents_raw: None,
        snapshot_json: String::new(),
        nodes: Vec::new(),
    })
}

fn hash_incidents(incidents: &[IncidentRow]) -> (u64, Option<Box<RawValue>>) {
    let mut h = Fnv64::default();
    let _ = serde_json::to_writer(&mut h, incidents);
    (h.0, serde_json::value::to_raw_value(incidents).ok())
}

fn ensure_delta(app: &App, full: bool) -> Arc<DeltaSnapshot> {
    static LOCKS: [Mutex<()>; 2] = [Mutex::new(()), Mutex::new(())];
    let idx = usize::from(full);
    let now_ms = Utc::now().timestamp_millis();
    if let Some(snap) = &read_snapshot(app)[idx].delta {
        if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
            return snap.clone();
        }
    }
    let _guard = lock_sync(&LOCKS[idx]);
    for attempt in 0..2 {
        let gen_mark = SNAPSHOT_GEN.load(Ordering::Acquire);
        let now_ms = Utc::now().timestamp_millis();
        if let Some(snap) = &read_snapshot(app)[idx].delta {
            if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
                return snap.clone();
            }
        }
        let now_ts = Utc::now().timestamp();
        let incidents = app.db.public_incidents(None, now_ts).unwrap_or_default();
        let (inc_hash, inc_raw) = hash_incidents(&incidents);
        let built = with_visible_nodes(app, full, |views| {
            compile_delta_snapshot(views, &incidents, inc_hash, inc_raw, now_ms, now_ts, full)
        })
        .unwrap_or_else(|_| empty_delta(now_ms, now_ts, full, inc_hash));

        let mut cache = write_snapshot(app);
        if SNAPSHOT_GEN.load(Ordering::Acquire) == gen_mark {
            if !built.snapshot_json.is_empty() {
                cache[idx].delta = Some(built.clone());
            }
            return built;
        }
        drop(cache);
        if attempt == 1 {
            return built;
        }
    }
    empty_delta(now_ms, Utc::now().timestamp(), full, 0)
}

fn ensure_scoped_delta(app: &App, meta: &SessionMeta) -> Arc<DeltaSnapshot> {
    static SHARDS: [Mutex<()>; 16] = [const { Mutex::new(()) }; 16];
    let key = scoped_cache_key(meta);
    let now_ms = Utc::now().timestamp_millis();
    {
        let map = app.scoped_frames.read().unwrap_or_else(|e| e.into_inner());
        if let Some(snap) = map.get(&key).and_then(|f| f.delta.as_ref()) {
            if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
                return snap.clone();
            }
        }
    }
    let mut kh = Fnv64::default();
    let _ = kh.write_all(key.as_bytes());
    let _guard = lock_sync(&SHARDS[(kh.0 as usize) & 15]);
    for attempt in 0..2 {
        let gen_mark = SNAPSHOT_GEN.load(Ordering::Acquire);
        let now_ms = Utc::now().timestamp_millis();
        {
            let map = app.scoped_frames.read().unwrap_or_else(|e| e.into_inner());
            if let Some(snap) = map.get(&key).and_then(|f| f.delta.as_ref()) {
                if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
                    return snap.clone();
                }
            }
        }
        let now_ts = Utc::now().timestamp();
        let incidents = app.db.public_incidents(None, now_ts).unwrap_or_default();
        let (inc_hash, inc_raw) = hash_incidents(&incidents);
        let built = with_scoped_nodes(app, meta, |views| {
            compile_delta_snapshot(views, &incidents, inc_hash, inc_raw, now_ms, now_ts, false)
        })
        .unwrap_or_else(|_| empty_delta(now_ms, now_ts, false, inc_hash));

        let mut map = app.scoped_frames.write().unwrap_or_else(|e| e.into_inner());
        if SNAPSHOT_GEN.load(Ordering::Acquire) == gen_mark {
            if !built.snapshot_json.is_empty() {
                if map.len() >= 64 && !map.contains_key(&key) {
                    map.retain(|_, f| {
                        (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(f.at))
                            || f.delta
                                .as_ref()
                                .is_some_and(|d| (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(d.at_ms)))
                    });
                    if map.len() >= 64 {
                        map.clear();
                    }
                }
                map.entry(key).or_default().delta = Some(built.clone());
            }
            return built;
        }
        drop(map);
        if attempt == 1 {
            return built;
        }
    }
    empty_delta(now_ms, Utc::now().timestamp(), false, 0)
}

fn diff_delta_snapshot(snap: &DeltaSnapshot, state: &mut DeltaState) -> String {
    if snap.snapshot_json.is_empty() {
        return String::new();
    }
    if !state.initialized {
        state.initialized = true;
        state.nodes.clear();
        for entry in &snap.nodes {
            state.nodes.insert(entry.id, (entry.slow_h, entry.fast_h));
        }
        state.incidents_hash = snap.inc_hash;
        return snap.snapshot_json.clone();
    }

    #[derive(Serialize)]
    struct Upsert<'a> {
        id: i64,
        online: bool,
        last_seen: i64,
        last_seen_ago: Option<i64>,
        mute_until: i64,
        day_rx: i64,
        day_tx: i64,
        month_rx: i64,
        month_tx: i64,
        month_used: i64,
        total_rx: i64,
        total_tx: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        fast: Option<&'a RawValue>,
        #[serde(skip_serializing_if = "Option::is_none")]
        node: Option<&'a RawValue>,
    }

    #[derive(Serialize)]
    struct DeltaEnvelope<'a> {
        #[serde(rename = "type")]
        kind: &'static str,
        admin: bool,
        ts: i64,
        upserts: Vec<Upsert<'a>>,
        removed: Vec<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        incidents: Option<&'a RawValue>,
    }

    let mut next_state = HashMap::with_capacity(snap.nodes.len());
    let mut upserts = Vec::new();
    for entry in &snap.nodes {
        next_state.insert(entry.id, (entry.slow_h, entry.fast_h));
        let prev = state.nodes.get(&entry.id).copied();
        if prev == Some((entry.slow_h, entry.fast_h)) {
            continue;
        }
        let send_full = prev.is_none_or(|(prev_slow, _)| prev_slow != entry.slow_h);
        upserts.push(Upsert {
            id: entry.id,
            online: entry.online,
            last_seen: entry.last_seen,
            last_seen_ago: entry.last_seen_ago,
            mute_until: entry.mute_until,
            day_rx: entry.day_rx,
            day_tx: entry.day_tx,
            month_rx: entry.month_rx,
            month_tx: entry.month_tx,
            month_used: entry.month_used,
            total_rx: entry.total_rx,
            total_tx: entry.total_tx,
            fast: entry.fast_raw.as_deref(),
            node: if send_full { entry.node_raw.as_deref() } else { None },
        });
    }

    let mut removed: Vec<i64> = state
        .nodes
        .keys()
        .copied()
        .filter(|id| !next_state.contains_key(id))
        .collect();
    removed.sort_unstable();
    state.nodes = next_state;

    let inc_changed = state.incidents_hash != snap.inc_hash;
    state.incidents_hash = snap.inc_hash;

    serde_json::to_string(&DeltaEnvelope {
        kind: "delta",
        admin: snap.admin,
        ts: snap.ts,
        upserts,
        removed,
        incidents: if inc_changed { snap.incidents_raw.as_deref() } else { None },
    })
    .unwrap_or_default()
}

pub(crate) fn next_delta_frame(app: &App, full: bool, state: &mut DeltaState) -> String {
    let snap = ensure_delta(app, full);
    diff_delta_snapshot(&snap, state)
}

async fn run_delta_stream(app: Shared, mut socket: WebSocket, session: Option<String>, gzip: bool) {
    let mut rx = subscribe_ticks(&app);
    let mut state = DeltaState::default();
    let mut last_audience_key: Option<(u8, String)> = None;
    let mut initial = true;
    loop {
        if initial {
            initial = false;
        } else if !wait_next_tick(&mut rx, &mut socket).await {
            break;
        }
        let Some(audience) = resolve_audience(&app, session.as_deref()) else {
            break;
        };
        let key = match &audience {
            Audience::Public => (0_u8, String::new()),
            Audience::Admin => (1_u8, String::new()),
            Audience::Scoped(meta) => (2_u8, format!("{}:{}", meta.role, meta.allowed_groups)),
        };
        if last_audience_key.as_ref() != Some(&key) {
            state = DeltaState::default();
            last_audience_key = Some(key);
        }
        let text = match &audience {
            Audience::Public => next_delta_frame(&app, false, &mut state),
            Audience::Admin => next_delta_frame(&app, true, &mut state),
            Audience::Scoped(meta) => {
                let snap = ensure_scoped_delta(&app, meta);
                diff_delta_snapshot(&snap, &mut state)
            }
        };
        if text.is_empty() {
            continue;
        }
        let msg = if gzip {
            let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            let _ = enc.write_all(text.as_bytes());
            Message::Binary(enc.finish().unwrap_or_default().into())
        } else {
            Message::Text(text.into())
        };
        if !matches!(tokio::time::timeout(SEND_LIMIT, socket.send(msg)).await, Ok(Ok(()))) {
            break;
        }
    }
}
