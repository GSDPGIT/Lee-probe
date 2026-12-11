//! The panel and public-status HTTP surface.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, FromRequestParts, Path, Query, Request, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tracing::{debug, info, warn};

use crate::agent_ws::{self, Agent};
use crate::auth::{
    authed, client_ip, current_session, hash_password, issue_password_session, issued_at, random_token,
    session_user, with_cookies,
};
use crate::db::{self, Db, Node, NodePatch, PingTask, Traffic, TrafficPatch};
use crate::zone::Zone;
pub use crate::{App, Shared};

pub type BodyResult<T> = Result<Json<T>, JsonRejection>;
pub(crate) use fail as err;

impl db::SessionMeta {
    /// Whether this session may access resources belonging to `group`.
    /// Primary `admin` sessions and sub-accounts with empty or `"*"` `allowed_groups`
    /// have fleet-wide group visibility; otherwise `group` must match one of the
    /// comma-separated group names (case-insensitively).
    pub fn allows_group(&self, group: &str) -> bool {
        if self.role == "admin" {
            return true;
        }
        let allowed = self.allowed_groups.trim();
        if allowed.is_empty() || allowed == "*" {
            return true;
        }
        let target = group.trim();
        allowed
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .any(|g| g == "*" || (!target.is_empty() && g.eq_ignore_ascii_case(target)))
    }

    pub fn allowed_groups_list(&self) -> Vec<String> {
        self.allowed_groups
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "*")
            .map(str::to_owned)
            .collect()
    }
}

/// Present only on requests carrying a valid `admin` session. Handlers taking it
/// cannot be reached unauthenticated or by `operator` / `viewer` sub-accounts.
pub struct Admin;

impl FromRequestParts<Shared> for Admin {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, Self::Rejection> {
        match session_user(app, &parts.headers) {
            Some(m) if m.role == "admin" => Ok(Admin),
            Some(_) => Err(answer(StatusCode::FORBIDDEN, "当前账号权限不足（需要管理员权限）")),
            None => Err(answer(StatusCode::UNAUTHORIZED, "登录已失效，请重新登录")),
        }
    }
}

/// Present on requests carrying a live `admin` or `operator` session.
#[derive(Debug, Clone)]
pub struct OperatorUser(pub db::SessionMeta);

impl OperatorUser {
    #[cfg(test)]
    pub fn admin() -> Self {
        Self(db::SessionMeta {
            expires_at: i64::MAX,
            user_id: 0,
            username: "admin".into(),
            role: "admin".into(),
            allowed_groups: String::new(),
        })
    }
}

impl FromRequestParts<Shared> for OperatorUser {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, Self::Rejection> {
        match session_user(app, &parts.headers) {
            Some(m) if matches!(m.role.as_str(), "admin" | "operator") => Ok(Self(m)),
            Some(_) => Err(answer(StatusCode::FORBIDDEN, "只读账号无权执行此操作")),
            None => Err(answer(StatusCode::UNAUTHORIZED, "登录已失效，请重新登录")),
        }
    }
}

/// Present on requests carrying any live panel session (`admin`, `operator`, or `viewer`).
#[derive(Debug, Clone)]
pub struct ViewerUser(pub db::SessionMeta);

impl ViewerUser {
    pub fn from_headers(app: &App, headers: &HeaderMap) -> Option<Self> {
        if from_other_origin(headers) {
            return None;
        }
        session_user(app, headers).map(Self)
    }
}

impl FromRequestParts<Shared> for ViewerUser {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, Self::Rejection> {
        match session_user(app, &parts.headers) {
            Some(m) => Ok(Self(m)),
            None => Err(answer(StatusCode::UNAUTHORIZED, "登录已失效，请重新登录")),
        }
    }
}

/// Whether a page other than the panel sent this request. `SameSite=Lax` holds
/// a cookie back from other *sites*, but a sibling subdomain of the hub's
/// registrable domain is the same site: its script may send a request without a
/// body (`no-cors`, no preflight) and the cookie goes along, which suffices for
/// a token reset or a vacuum. Browsers name where a request came from in
/// `Sec-Fetch-Site`; only `same-origin` is the panel itself. The header is
/// absent from a client that is not a browser, from a browser too old to send
/// it, and from every browser on a plain-http address other than loopback; the
/// last two are not told apart from the panel.
fn split_host_port(authority: &str) -> (&str, Option<u16>) {
    let authority = authority.trim();
    if let Some(rest) = authority.strip_prefix('[') {
        if let Some((v6, after)) = rest.split_once(']') {
            let port = after.strip_prefix(':').and_then(|p| p.parse::<u16>().ok());
            return (authority.get(..v6.len() + 2).unwrap_or(authority), port);
        }
    }
    match authority.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (h, p.parse::<u16>().ok()),
        _ => (authority, None),
    }
}

fn origin_matches_host(origin: &str, host_header: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(origin) else { return false };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(origin_host) = url.host_str() else { return false };
    let (req_host, req_port) = split_host_port(host_header);
    if req_host.is_empty() || !origin_host.eq_ignore_ascii_case(req_host) {
        return false;
    }
    match (url.port(), req_port) {
        (Some(op), Some(rp)) => op == rp,
        (None, Some(rp)) => url.port_or_known_default() == Some(rp),
        (None, None) => true,
        (Some(_), None) => false,
    }
}

fn from_other_origin(headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site") {
        return site != "same-origin";
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let Ok(origin) = origin.to_str() else { return true };
        let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok()) else {
            return true;
        };
        return !origin_matches_host(origin, host);
    }
    false
}

fn cors_public(res: impl IntoResponse) -> Response {
    let mut response = res.into_response();
    response
        .headers_mut()
        .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, header::HeaderValue::from_static("*"));
    response
}

fn cross_site_write(method: &Method, headers: &HeaderMap) -> bool {
    !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) && from_other_origin(headers)
}

/// Refuses writes from another origin before any handler sees them, so a route
/// added later is covered without remembering to ask.
pub async fn same_origin_writes(request: Request, next: Next) -> Response {
    if cross_site_write(request.method(), request.headers()) {
        return answer(StatusCode::FORBIDDEN, "请求来自其他网站，已拒绝");
    }
    next.run(request).await
}

/// Marks a response whose text was written for the reader; see [`plain_errors`].
#[derive(Clone)]
struct Written;

/// An error response carrying `text` as written. Every error the hub composes
/// is built here.
pub(crate) fn answer(status: StatusCode, text: impl Into<String>) -> Response {
    let mut response = (status, text.into()).into_response();
    response.extensions_mut().insert(Written);
    response
}

/// A structured JSON error/precondition response that bypasses [`plain_errors`].
pub(crate) fn json_answer(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response.extensions_mut().insert(Written);
    response
}

/// What a failure this hub cannot explain to the reader says instead.
pub(crate) const INTERNAL: &str = "hub 内部出错，详细原因见 hub 日志";

/// Answers an error: 400 with the outermost [`crate::Shown`] message in its
/// chain, or, without one, 500 with [`INTERNAL`]. The chain is logged in full
/// either way, the underlying cause of a shown message included.
pub(crate) fn fail(e: impl Into<anyhow::Error>) -> Response {
    let e = e.into();
    match e.downcast_ref::<crate::Shown>() {
        Some(shown) => {
            info!("request refused: {e:#}");
            answer(StatusCode::BAD_REQUEST, shown.0.clone())
        }
        None => {
            warn!("request failed: {e:#}");
            answer(StatusCode::INTERNAL_SERVER_ERROR, INTERNAL)
        }
    }
}

fn bad(message: &str) -> Response {
    answer(StatusCode::BAD_REQUEST, message)
}

fn no_such_node() -> Response {
    answer(StatusCode::NOT_FOUND, "节点不存在，可能已被删除")
}

/// The last step of every response. An error the hub composed passes as it is;
/// any other -- an extractor's rejection, the body limit's 413, a bare status --
/// would carry axum's English wording or nothing, and is given a fixed text for
/// its status instead.
pub async fn plain_errors(response: Response) -> Response {
    let status = response.status();
    if !(status.is_client_error() || status.is_server_error())
        || response.extensions().get::<Written>().is_some()
    {
        return response;
    }
    let text = match status {
        StatusCode::UNAUTHORIZED => "登录已失效，请重新登录",
        StatusCode::NOT_FOUND => "请求的内容不存在",
        StatusCode::PAYLOAD_TOO_LARGE => "提交的内容过大",
        s if s.is_server_error() => INTERNAL,
        _ => "请求格式不对",
    };
    // Only the body is replaced: a 405 keeps its `Allow`, for one.
    let (mut parts, _) = response.into_parts();
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.insert(header::CONTENT_TYPE, header::HeaderValue::from_static("text/plain; charset=utf-8"));
    Response::from_parts(parts, text.into())
}

// ---- read paths, shared between the panel and the public page ----

/// Everything a report may expose under `metrics`: the agent contract minus the
/// raw kernel counters, which are a wire-protocol detail disclosing a machine's
/// entire lifetime traffic, plus the four traffic figures `node_view` fills in.
/// The panel additionally sees `iface`.
/// In sorted order, the order [`MetricsView`] writes them in.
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

/// The addresses the panel shows for a node, each with where it comes from: at
/// most one per family, v4 first, the one the machine is reached by. The agent
/// reports its interfaces; `exits` are where the hub saw it: the address its
/// session arrived from, and the one a short second connection arrived from in
/// the other family, each in dotted form for IPv4.
///
/// Per family an address set by hand comes first, then a public one on the
/// interface. Failing both, where the interface holds only a private address of
/// that family -- NAT, or a proxy in front -- the public address the hub saw in
/// it, its exit, stands in. An exit in a family the interface does not hold is a
/// translator such as NAT64 or WARP and is left out.
///
/// Private addresses appear only when nothing public is known, as where hub and
/// node share a network and they are all there is. The session's own exit alone
/// is the fallback for an agent reporting no interface.
fn addresses<'a>(
    exits: [&'a str; 2],
    (ipv4, ipv6): (&'a str, &'a str),
    (pin4, pin6): (&'a str, &'a str),
) -> Vec<(&'a str, &'static str)> {
    let public =
        |a: &str, v6: bool| a.parse::<IpAddr>().is_ok_and(|a| a.is_ipv6() == v6 && agent_ws::public(a));
    let family = |pin: &'a str, held: &'a str, v6: bool| {
        if !pin.is_empty() {
            Some((pin, "manual"))
        } else if public(held, v6) {
            Some((held, "interface"))
        } else if held.is_empty() {
            None
        } else {
            exits.into_iter().find(|ip| public(ip, v6)).map(|exit| (exit, "exit"))
        }
    };
    let shown: Vec<_> = [family(pin4, ipv4, false), family(pin6, ipv6, true)].into_iter().flatten().collect();
    if !shown.is_empty() {
        return shown;
    }
    let held: Vec<_> = [ipv4, ipv6].into_iter().filter(|a| !a.is_empty()).map(|a| (a, "interface")).collect();
    if !held.is_empty() {
        return held;
    }
    [exits[0]].into_iter().filter(|a| !a.is_empty()).map(|a| (a, "connection")).collect()
}

/// One node as the UI consumes it: stored config, live metrics and the hub's
/// accumulated traffic in a single object, serialized straight from what it
/// borrows into the frame. Building a `Value` per node first, then serializing
/// and freeing it, would cost 212,761 instructions per report against 162,356
/// (callgrind, 100 nodes reporting each second, 8 visitors).
///
/// Fields are declared in sorted key order, the order a `json!` object emits
/// them, so the frame keeps its bytes. Those marked to skip when `None` are the
/// panel's: `node_view` fills them only for the full view, and the public one
/// leaves them out entirely.
#[derive(Serialize)]
struct NodeView<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    addresses: Option<Vec<Address<'a>>>,
    agent_version: &'a str,
    arch: &'a str,
    billing_cycle: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    billing_timezone: Option<&'a str>,
    country: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    country_auto: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    country_pin: Option<&'a str>,
    cpu_cores: i64,
    cpu_name: &'a str,
    currency: &'a str,
    day_rx: i64,
    day_tx: i64,
    disk_total: i64,
    expires_at: Option<&'a str>,
    expires_in: Option<i64>,
    group: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    hostname: Option<&'a str>,
    id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    interval: Option<Option<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ip: Option<&'a str>,
    #[serde(skip_serializing_if = "str::is_empty")]
    ip_rir_country: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    ipv4: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ipv4_auto: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ipv4_pin: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ipv6: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ipv6_auto: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ipv6_pin: Option<&'a str>,
    kernel: &'a str,
    last_seen: i64,
    last_seen_ago: Option<i64>,
    mem_total: i64,
    metrics: Option<MetricsView<'a>>,
    month_rx: i64,
    month_start: &'a str,
    month_tx: i64,
    month_used: i64,
    mute_until: i64,
    name: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    net_diag: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    notify: Option<bool>,
    online: bool,
    os: &'a str,
    price: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    probe_extra: Option<i64>,
    public: bool,
    public_remark: &'a str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    rbl_hits: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remark: Option<&'a str>,
    sla_30d: Option<f64>,
    sort: i64,
    swap_total: i64,
    total_rx: i64,
    total_tx: i64,
    traffic_base: u32,
    traffic_limit: i64,
    traffic_mode: &'a str,
    traffic_reset_day: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    traffic_reset_time: Option<u32>,
    uptime_bars: Option<[u8; 30]>,
    virt: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    watch_targets: Option<&'a str>,
}

#[derive(Serialize)]
struct Address<'a> {
    address: &'a str,
    source: &'a str,
}

/// A node's `metrics`: the latest report through the [`PUBLIC_METRICS`]
/// allowlist, with the four traffic figures taken from the hub's own row, plus
/// `iface` for the panel. An allowlist rather than a denylist, for the panel as
/// well: the agent ships from its own repository, so a field added there would
/// otherwise reach anonymous visitors the day it is released, and a node token
/// in the wrong hands could fill the panel's frame with whatever it sends. No
/// address, hostname or private note may ever reach a visitor.
struct MetricsView<'a> {
    report: &'a agent_ws::Report,
    traffic: &'a Traffic,
    full: bool,
    strip_hardware: bool,
}

impl Serialize for MetricsView<'_> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = s.serialize_map(None)?;
        // `PUBLIC_METRICS` is in sorted order, and `iface` goes where it sorts.
        let mut iface = self.full.then(|| self.report.iface()).flatten();
        // The same figures as the top-level ones, from the same row, in the
        // order of `INJECTED`; a key added there fails to compile here. Both
        // official themes refuse a node's live view without them.
        let traffic: [i64; agent_ws::INJECTED.len()] =
            [self.traffic.total_rx, self.traffic.total_tx, self.traffic.month_rx, self.traffic.month_tx];
        for key in PUBLIC_METRICS {
            if let Some(value) = iface.filter(|_| "iface" < key) {
                map.serialize_entry("iface", value)?;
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
            let injected = agent_ws::INJECTED.iter().position(|k| *k == key).map(|i| traffic[i]);
            if let Some(value) = injected {
                map.serialize_entry(key, &value)?;
            } else if key == "load" {
                if let Some(load) = self.report.load() {
                    map.serialize_entry(key, load)?;
                }
            } else if key == "disks" {
                if let Some(disks) = self.report.disks() {
                    map.serialize_entry(key, disks)?;
                }
            } else if key == "containers" {
                if let Some(containers) = self.report.containers() {
                    map.serialize_entry(key, containers)?;
                }
            } else if key == "gpus" {
                if let Some(gpus) = self.report.gpus() {
                    map.serialize_entry(key, gpus)?;
                }
            } else if key == "pve" {
                if let Some(pve) = self.report.pve() {
                    map.serialize_entry(key, pve)?;
                }
            } else if key == "routes" {
                if let Some(routes) = self.report.routes() {
                    map.serialize_entry(key, routes)?;
                }
            } else if key == "services" {
                if let Some(services) = self.report.services() {
                    map.serialize_entry(key, services)?;
                }
            } else if key == "smart" {
                if let Some(smart) = self.report.smart() {
                    map.serialize_entry(key, smart)?;
                }
            } else if key == "ssh_failed" {
                if let Some(failed) = self.report.figure(key) {
                    map.serialize_entry(key, failed)?;
                }
                if let Some(status) = self.full.then(|| self.report.ssh_status()).flatten() {
                    map.serialize_entry("ssh_status", status)?;
                }
            } else if key == "unlocks" {
                if let Some(unlocks) = self.report.unlocks() {
                    map.serialize_entry(key, unlocks)?;
                }
            } else if key == "ups" {
                if let Some(ups) = self.report.ups() {
                    map.serialize_entry(key, ups)?;
                }
            } else if key == "zfs" {
                if let Some(zfs) = self.report.zfs() {
                    map.serialize_entry(key, zfs)?;
                }
            } else if let Some(value) = self.report.figure(key) {
                map.serialize_entry(key, value)?;
            }
        }
        if let Some(value) = iface {
            map.serialize_entry("iface", value)?;
        }
        map.end()
    }
}

#[allow(clippy::too_many_arguments)]
fn node_view<'a>(
    node: &'a Node,
    current: Option<&'a Agent>,
    traffic: &'a Traffic,
    sla: db::NodeSla,
    full: bool,
    now: DateTime<Utc>,
    hub: &Zone,
    probe_diag: Option<db::ProbeDiagSummary>,
) -> NodeView<'a> {
    // The three capacities arrive in every `Metrics`. The stored figure follows the
    // reports a minute at a time and as the session ends, so it lags a disk mounted
    // while the agent runs -- the agent re-reads its mount table every sample so
    // that it appears -- by up to a minute. Using the report while a node is
    // connected keeps every consumer of this view on one number: the card reads the
    // live metrics and the detail page reads these, which would otherwise show the
    // same machine two different capacities. Offline, the stored figure is the last
    // one reported. No floor is applied: a host whose swap has just been disabled
    // reports zero and means it. A node connected but not yet reporting holds
    // no report, and the stored figure stands.
    let live = |key: &str, stored: i64| {
        current.and_then(|a| a.metrics.as_ref()?.figure(key)?.as_i64()).unwrap_or(stored)
    };
    // The live entry while connected, the stored one afterwards. Zero means
    // connected but not yet reporting, which is not a timestamp, so it falls
    // back to the stored value and "offline since" survives the gap.
    let last_seen = current.map(|a| a.last_seen).filter(|t| *t > 0).unwrap_or(node.last_seen);
    let online = current.is_some();
    let net_diag = crate::netdiag::diagnose_node(
        online,
        last_seen,
        node.down_since,
        node.mute_until,
        now.timestamp(),
        probe_diag,
    );
    // Address and private notes never leave the panel. The token is not here at
    // all: the panel reads it from `node_token` as it shows the install command.
    let private = |value: &'a str| full.then_some(value);
    let held = (node.ipv4.as_str(), node.ipv6.as_str());
    let (pin4, pin6) = (node.ipv4_pin.as_str(), node.ipv6_pin.as_str());
    let exits = [node.ip.as_str(), node.ip_other.as_str()];
    // What each family shows with its own pin cleared and the other's kept,
    // for the edit form to offer as the fallback.
    let auto = |pins, v6: bool| {
        full.then(|| {
            addresses(exits, held, pins)
                .into_iter()
                .find(|(a, _)| a.contains(':') == v6)
                .map_or("", |(a, _)| a)
        })
    };
    NodeView {
        addresses: full.then(|| {
            addresses(exits, held, (pin4, pin6))
                .into_iter()
                .map(|(address, source)| Address { address, source })
                .collect()
        }),
        agent_version: &node.agent_version,
        arch: &node.arch,
        billing_cycle: &node.billing_cycle,
        billing_timezone: private(&node.billing_timezone),
        // A country rather than an address: it indicates which region a node sits
        // in, which is what a status page conveys, without locating it. The
        // address it was derived from remains behind the panel.
        country: if node.country_pin.is_empty() { &node.country } else { &node.country_pin },
        country_auto: private(&node.country),
        country_pin: private(&node.country_pin),
        cpu_cores: node.cpu_cores,
        cpu_name: &node.cpu_name,
        currency: &node.currency,
        // Of the same nature as the month and lifetime figures beside it, which
        // the public page already shows, so these are public as well.
        day_rx: traffic.day_rx,
        day_tx: traffic.day_tx,
        disk_total: live("disk_total", node.disk_total),
        expires_at: node.expires_at.as_deref(),
        // Counted on the node's billing calendar, the one renewal follows. A page
        // counting on the visitor's clock would, with the provider on UTC and the
        // visitor on UTC+8, show every online node expired for eight hours each
        // cycle before the hub rolls its date forward.
        expires_in: node
            .expires_at
            .as_deref()
            .and_then(|d| d.parse::<NaiveDate>().ok())
            .map(|d| (d - Zone::billing(&node.billing_timezone, hub).date(now)).num_days()),
        // Named by the operator for the status page to divide the list by, so
        // public like the node's name. Empty is ungrouped.
        group: &node.group,
        hostname: private(&node.hostname),
        id: node.id,
        interval: full.then(|| current.and_then(Agent::interval)),
        ip: private(&node.ip),
        ip_rir_country: &node.ip_rir_country,
        ipv4: private(&node.ipv4),
        ipv4_auto: auto(("", pin6), false),
        ipv4_pin: private(&node.ipv4_pin),
        ipv6: private(&node.ipv6),
        ipv6_auto: auto((pin4, ""), true),
        ipv6_pin: private(&node.ipv6_pin),
        kernel: &node.kernel,
        last_seen,
        // Counted on the hub's clock, for the same reason as `expires_in`: a page
        // subtracting `last_seen` from its own clock is off by as much as that
        // clock is, and one eight hours fast shows a node that dropped a minute
        // ago as offline for eight hours. Null for a node never seen.
        last_seen_ago: (last_seen > 0).then(|| (now.timestamp() - last_seen).max(0)),
        mem_total: live("mem_total", node.mem_total),
        metrics: current.and_then(|a| a.metrics.as_ref()).map(|report| MetricsView {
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
        notify: full.then_some(node.notify),
        online,
        os: &node.os,
        price: node.price,
        probe_extra: full.then_some(node.probe_extra),
        public: node.public,
        // Written by the operator for visitors, unlike `remark`.
        public_remark: &node.public_remark,
        rbl_hits: crate::netdiag::parse_rbl_hits(&node.rbl_hits),
        remark: private(&node.remark),
        sla_30d: sla.0,
        sort: node.sort,
        swap_total: live("swap_total", node.swap_total),
        total_rx: traffic.total_rx,
        total_tx: traffic.total_tx,
        // How the provider counts a GB, which this node's traffic is written
        // out in so the figures match its dashboard. Public: it describes the
        // provider's arithmetic, not the machine.
        traffic_base: node.traffic_base,
        traffic_limit: node.traffic_limit,
        traffic_mode: &node.traffic_mode,
        traffic_reset_day: node.traffic_reset_day,
        traffic_reset_time: full.then_some(node.traffic_reset_time),
        uptime_bars: sla.1,
        virt: &node.virt,
        watch_targets: private(&node.watch_targets),
    }
}

/// 60-second memory cache of 30-day SLA percentages, 30-day health bars, and
/// 15-second probe blockage diagnosis summaries.
#[derive(Default)]
pub struct SlaCache {
    at_sec: i64,
    by_node: std::collections::HashMap<i64, db::NodeSla>,
    diag_at_sec: i64,
    diag_by_node: std::collections::HashMap<i64, db::ProbeDiagSummary>,
}

fn lock_sync<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match m.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            let wait = || m.lock().unwrap_or_else(|e| e.into_inner());
            match tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor()) {
                Ok(tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(wait),
                _ => wait(),
            }
        }
    }
}

fn sla_for_nodes(
    app: &App,
    now: DateTime<Utc>,
    hub: &Zone,
) -> std::collections::HashMap<i64, db::NodeSla> {
    static SLA_BUILD: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let now_sec = now.timestamp();
    if let Ok(cache) = app.sla_cache.read() {
        if cache.at_sec != 0 && (0..60).contains(&(now_sec - cache.at_sec)) {
            return cache.by_node.clone();
        }
    }
    let _build = lock_sync(&SLA_BUILD);
    if let Ok(cache) = app.sla_cache.read() {
        if cache.at_sec != 0 && (0..60).contains(&(now_sec - cache.at_sec)) {
            return cache.by_node.clone();
        }
    }
    let fresh = app.db.sla_summary(now, hub).unwrap_or_default();
    if let Ok(mut cache) = app.sla_cache.write() {
        cache.at_sec = now_sec;
        cache.by_node = fresh.clone();
    }
    fresh
}

fn diag_for_nodes(app: &App, now_sec: i64) -> std::collections::HashMap<i64, db::ProbeDiagSummary> {
    static DIAG_BUILD: std::sync::Mutex<()> = std::sync::Mutex::new(());
    if let Ok(cache) = app.sla_cache.read() {
        if cache.diag_at_sec != 0 && (0..15).contains(&(now_sec - cache.diag_at_sec)) {
            return cache.diag_by_node.clone();
        }
    }
    let _build = lock_sync(&DIAG_BUILD);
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

/// Runs `f` on the views of every node the audience may see. One traffic query
/// and one read of the agents for the whole list, since this is what every
/// visitor to the public page loads; the views borrow from both, so the read is
/// held until `f` returns.
fn with_visible_nodes<T>(
    app: &App,
    full: bool,
    f: impl FnOnce(&[NodeView<'_>]) -> T,
) -> Result<T, anyhow::Error> {
    let nodes = app.db.nodes()?;
    let traffic = app.db.all_traffic();
    // Read before the agents' lock, as the two above are: a read of the
    // database can wait on a batch commit.
    let hub = app.db.hub_zone();
    let now = Utc::now();
    let sla = sla_for_nodes(app, now, &hub);
    let diag = diag_for_nodes(app, now.timestamp());
    let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
    let none = Traffic::default();
    let views: Vec<_> = nodes
        .iter()
        .filter(|n| full || n.public)
        .map(|n| {
            node_view(
                n,
                agents.get(&n.id),
                traffic.get(&n.id).unwrap_or(&none),
                sla.get(&n.id).copied().unwrap_or((None, None)),
                full,
                now,
                &hub,
                diag.get(&n.id).copied(),
            )
        })
        .collect();
    Ok(f(&views))
}

/// Renders node views for a non-admin RBAC sub-account (`operator` or `viewer`),
/// granting visibility to both public and private nodes in `meta.allowed_groups`
/// while withholding admin-only fields (`ip`, `remark`, `hostname`).
fn with_scoped_nodes<T>(
    app: &App,
    meta: &db::SessionMeta,
    f: impl FnOnce(&[NodeView<'_>]) -> T,
) -> Result<T, anyhow::Error> {
    let nodes = app.db.nodes()?;
    let traffic = app.db.all_traffic();
    let hub = app.db.hub_zone();
    let now = Utc::now();
    let sla = sla_for_nodes(app, now, &hub);
    let diag = diag_for_nodes(app, now.timestamp());
    let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
    let none = Traffic::default();
    let views: Vec<_> = nodes
        .iter()
        .filter(|n| meta.allows_group(&n.group))
        .map(|n| {
            node_view(
                n,
                agents.get(&n.id),
                traffic.get(&n.id).unwrap_or(&none),
                sla.get(&n.id).copied().unwrap_or((None, None)),
                false,
                now,
                &hub,
                diag.get(&n.id).copied(),
            )
        })
        .collect();
    Ok(f(&views))
}

fn scoped_cache_key(meta: &db::SessionMeta) -> String {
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

fn scoped_snapshot(app: &App, meta: &db::SessionMeta, gzip: bool) -> Frame {
    #[derive(serde::Serialize)]
    struct ScopedSnapshot<'a, 'b> {
        admin: bool,
        nodes: &'a [NodeView<'b>],
    }
    let key = scoped_cache_key(meta);
    let now = Utc::now().timestamp_millis();
    let fresh = |frame: &Frame| now >= frame.at && now - frame.at < SNAPSHOT_TTL_MS;
    {
        let frames = app.scoped_frames.read().unwrap_or_else(|e| e.into_inner());
        if let Some(frame) = frames.get(&key).filter(|f| fresh(f) && (!gzip || f.gzip.is_some())) {
            return frame.clone();
        }
    }
    let mut frames = app.scoped_frames.write().unwrap_or_else(|e| e.into_inner());
    if frames.len() >= 64 && !frames.contains_key(&key) {
        frames.retain(|_, frame| fresh(frame));
        if frames.len() >= 64 {
            frames.clear();
        }
    }
    let frame = frames.entry(key).or_default();
    if !fresh(frame) || frame.json.is_empty() {
        let text = with_scoped_nodes(app, meta, |views| {
            serde_json::to_string(&ScopedSnapshot { admin: false, nodes: views }).unwrap_or_default()
        })
        .unwrap_or_else(|_| r#"{"admin":false,"nodes":[]}"#.to_owned());
        *frame = Frame { at: now, json: text.into(), gzip: None, delta: None };
    }
    if gzip && frame.gzip.is_none() {
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        if std::io::Write::write_all(&mut out, frame.json.as_bytes()).is_ok() {
            frame.gzip = out.finish().ok().map(Into::into);
        }
    }
    frame.clone()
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
                axum::body::Bytes::from(scoped_snapshot(&app, meta, false).json),
            )
                .into_response();
        }
    }
    let full = viewer.is_some();
    if !full && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    // The same rendered frame the browser streams receive, for the same reason:
    // otherwise every visitor would rebuild every node's row against the
    // connection the agents write through.
    //
    // Compressed likewise, once per frame: left to the compression layer, every
    // request deflates the whole list again, about 6 ms of CPU for a thousand
    // nodes, and this route answers anyone. Already encoded, the layer passes
    // it through without adding the Vary it adds to what it compresses.
    if !full && accepts(&headers, "gzip") {
        return cors_public((
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CONTENT_ENCODING, "gzip"),
                (header::VARY, "accept-encoding"),
            ],
            live_gzip(&app),
        ));
    }
    let mut res =
        ([(header::CONTENT_TYPE, "application/json")], axum::body::Bytes::from(live_snapshot(&app, full)))
            .into_response();
    // Uncompressed by the hub and by Cloudflare: every node's address and
    // private notes beside strings an agent reports.
    if full {
        res.headers_mut()
            .insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store, no-transform"));
        res
    } else {
        cors_public(res)
    }
}

#[derive(Deserialize)]
pub struct Window {
    #[serde(default = "default_hours")]
    hours: i64,
    /// How many points the caller can draw. Absent means the full budget.
    points: Option<i64>,
    /// Which half the caller will draw, `metrics` or `ping`. Each tab draws one,
    /// and the other accounted for a third to two thirds of every response. Absent
    /// means both.
    series: Option<String>,
}

fn default_hours() -> i64 {
    6
}

const HISTORY_SLOTS: usize = 4;
static HISTORY_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(HISTORY_SLOTS);

pub async fn metrics(
    State(app): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Query(w): Query<Window>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if !readable_by(&app, viewer.as_ref(), id) {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let authed_viewer = viewer.is_some();
    // After the two point lookups above, so an unauthorised caller is told so
    // rather than asked to retry later.
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return cors_public(answer(StatusCode::SERVICE_UNAVAILABLE, "查询历史的请求太多，稍后再试"));
    };
    let hours = w.hours.clamp(1, app.db.retention_days() * 24);
    let span = span(hours, w.points, Utc::now().timestamp());
    let wants = |name: &str| w.series.as_deref().is_none_or(|s| s == name);
    let (want_metrics, want_ping) = (wants("metrics"), wants("ping"));
    let built = tokio::task::spawn_blocking(move || {
        let probes =
            if want_ping { app.db.ping_task_names(id).unwrap_or_else(|_| json!({})) } else { json!({}) };
        let probe_meta =
            if want_ping { app.db.ping_task_meta(id).unwrap_or_else(|_| json!({})) } else { json!({}) };
        let metrics = if want_metrics { app.db.metrics(id, span)? } else { vec![] };
        let (ping, loss) = if want_ping { app.db.ping_records(id, span)? } else { (vec![], json!({})) };
        anyhow::Ok(json!({
            "metrics": metrics, "ping": ping, "probes": probes, "probe_meta": probe_meta, "loss": loss, "step": span.step,
        }))
    })
    .await;
    let res = match built.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(body) => Json(body).into_response(),
        Err(e) => fail(e),
    };
    if authed_viewer { res } else { cors_public(res) }
}

#[derive(Deserialize)]
pub struct MatrixWindow {
    #[serde(default = "default_matrix_hours")]
    hours: i64,
}

fn default_matrix_hours() -> i64 {
    24
}

/// `GET /api/latency-matrix`: cross-node probe latency, P95, and loss matrix.
pub async fn latency_matrix(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(w): Query<MatrixWindow>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return cors_public(answer(StatusCode::SERVICE_UNAVAILABLE, "查询历史的请求太多，稍后再试"));
    };
    let hours = w.hours.clamp(1, app.db.retention_days() * 24);
    let now = Utc::now().timestamp();
    let built = tokio::task::spawn_blocking(move || match viewer {
        Some(ViewerUser(meta)) if meta.role == "admin" => app.db.latency_matrix(hours, true, now),
        Some(ViewerUser(meta)) => {
            let allowed_ids: std::collections::HashSet<i64> = app
                .db
                .nodes()?
                .into_iter()
                .filter(|n| meta.allows_group(&n.group))
                .map(|n| n.id)
                .collect();
            app.db.latency_matrix_filtered(hours, false, now, Some(&allowed_ids))
        }
        None => app.db.latency_matrix(hours, false, now),
    })
    .await;
    let res = match built.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(body) => Json(body).into_response(),
        Err(e) => fail(e),
    };
    cors_public(res)
}

#[derive(Deserialize)]
pub struct FocusProbesQuery {
    #[serde(default = "default_focus_limit")]
    limit: usize,
}

fn default_focus_limit() -> usize {
    24
}

/// `GET /api/nodes/focus-probes`: recent sparkline bars for each visible node's
/// first card-pinned probe (`card_pin = 1`).
pub async fn focus_probes(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<FocusProbesQuery>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let authed_viewer = viewer.is_some();
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return cors_public(answer(StatusCode::SERVICE_UNAVAILABLE, "查询历史的请求太多，稍后再试"));
    };
    let limit = q.limit.clamp(12, 60);
    let built = tokio::task::spawn_blocking(move || match viewer {
        Some(ViewerUser(meta)) if meta.role == "admin" => app.db.focus_probes(true, limit, None),
        Some(ViewerUser(meta)) => {
            let allowed_ids: std::collections::HashSet<i64> = app
                .db
                .nodes()?
                .into_iter()
                .filter(|n| meta.allows_group(&n.group))
                .map(|n| n.id)
                .collect();
            app.db.focus_probes(false, limit, Some(&allowed_ids))
        }
        None => app.db.focus_probes(false, limit, None),
    })
    .await;
    let res = match built.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(body) => Json(body).into_response(),
        Err(e) => fail(e),
    };
    if authed_viewer { res } else { cors_public(res) }
}

const FX_TTL_SECS: i64 = 12 * 3_600;
const FX_FALLBACK_RETRY_SECS: i64 = 600;
const FX_CURRENCIES: [&str; 6] = ["USD", "CNY", "EUR", "HKD", "JPY", "GBP"];

fn fallback_fx_rates() -> std::collections::HashMap<String, f64> {
    std::collections::HashMap::from([
        ("USD".to_owned(), 1.0),
        ("CNY".to_owned(), 7.25),
        ("EUR".to_owned(), 0.92),
        ("HKD".to_owned(), 7.78),
        ("JPY".to_owned(), 154.0),
        ("GBP".to_owned(), 0.79),
    ])
}

fn extract_fx_rates(val: Option<&Value>) -> Option<std::collections::HashMap<String, f64>> {
    let obj = val?.as_object()?;
    let mut out = std::collections::HashMap::with_capacity(FX_CURRENCIES.len());
    for code in FX_CURRENCIES {
        let rate = obj.get(code).and_then(Value::as_f64)?;
        if !rate.is_finite() || rate <= 0.0 {
            return None;
        }
        out.insert(code.to_owned(), rate);
    }
    Some(out)
}

/// `GET /api/rates`: live USD-base FX rates cached 12 hours in memory + SQLite,
/// with automatic static fallback cached for 10 minutes on upstream failure.
pub async fn fx_rates(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let now = Utc::now().timestamp();
    let read_cached = |now: i64| -> Option<Response> {
        let guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.rates.is_empty()
            && ((guard.source == "live" && now.saturating_sub(guard.fetched_at) < FX_TTL_SECS)
                || (guard.source != "live" && now < guard.next_retry_at))
        {
            return Some(cors_public(Json(json!({
                "base": "USD",
                "updated_at": guard.fetched_at,
                "source": guard.source,
                "rates": guard.rates,
            }))));
        }
        None
    };

    if let Some(hit) = read_cached(now) {
        return hit;
    }

    // Coalesce concurrent cold-start / expiry refreshes behind a singleflight lock.
    let _inflight = app.fx_fetch_lock.lock().await;
    let now = Utc::now().timestamp();
    if let Some(hit) = read_cached(now) {
        return hit;
    }

    if let Some(saved) = app.db.get("fx_rates_json").and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        let updated_at = saved.get("updated_at").and_then(Value::as_i64).unwrap_or(0);
        if let Some(rates) = (now.saturating_sub(updated_at) < FX_TTL_SECS)
            .then(|| extract_fx_rates(saved.get("rates")))
            .flatten()
        {
            let source = saved.get("source").and_then(Value::as_str).unwrap_or("live").to_owned();
            let mut guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
            guard.fetched_at = updated_at;
            guard.next_retry_at = updated_at.saturating_add(FX_TTL_SECS);
            guard.source = source.clone();
            guard.rates = rates.clone();
            return cors_public(Json(json!({
                "base": "USD",
                "updated_at": updated_at,
                "source": source,
                "rates": rates,
            })));
        }
    }

    const FX_MAX_BODY_BYTES: usize = 64 * 1024;
    let fetched = if cfg!(test) {
        None
    } else {
        match app
            .http
            .get("https://open.er-api.com/v6/latest/USD")
            .timeout(std::time::Duration::from_secs(4))
            .send()
            .await
        {
            Ok(mut resp) if resp.status().is_success() => {
                let mut body = Vec::new();
                let mut ok = resp.content_length().is_none_or(|n| n as usize <= FX_MAX_BODY_BYTES);
                while ok {
                    match resp.chunk().await {
                        Ok(Some(chunk)) => {
                            if body.len().saturating_add(chunk.len()) > FX_MAX_BODY_BYTES {
                                ok = false;
                                break;
                            }
                            body.extend_from_slice(&chunk);
                        }
                        Ok(None) => break,
                        Err(_) => {
                            ok = false;
                            break;
                        }
                    }
                }
                if ok {
                    serde_json::from_slice::<Value>(&body)
                        .ok()
                        .and_then(|v| extract_fx_rates(v.get("rates")))
                } else {
                    None
                }
            }
            _ => None,
        }
    };

    if let Some(rates) = fetched {
        let payload = json!({
            "base": "USD",
            "updated_at": now,
            "source": "live",
            "rates": rates,
        });
        let _ = app.db.set("fx_rates_json", &payload.to_string());
        let mut guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
        guard.fetched_at = now;
        guard.next_retry_at = now.saturating_add(FX_TTL_SECS);
        guard.source = "live".to_owned();
        guard.rates = rates;
        return cors_public(Json(payload));
    }

    let rates = fallback_fx_rates();
    let mut guard = app.fx_rates.lock().unwrap_or_else(|e| e.into_inner());
    guard.fetched_at = now;
    guard.next_retry_at = now.saturating_add(FX_FALLBACK_RETRY_SECS);
    guard.source = "fallback".to_owned();
    guard.rates = rates.clone();
    cors_public(Json(json!({
        "base": "USD",
        "updated_at": now,
        "source": "fallback",
        "rates": rates,
    })))
}

// ---- Dynamic Public SVG Status Badges ----

#[derive(Deserialize, Default)]
pub struct BadgeQuery {
    #[serde(default)]
    theme: Option<String>,
    #[serde(default)]
    label: Option<String>,
}

/// Strictly escapes all five XML special characters and strips control chars so
/// operator/agent strings rendered into SVG badges can never inject elements or
/// attributes (eliminating stored/reflected SVG XSS).
fn svg_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars().filter(|c| !c.is_control()) {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn svg_text_width(text: &str) -> u32 {
    let px: f64 = text
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if c.is_ascii() { 6.7 } else { 12.2 })
        .sum();
    px.ceil() as u32
}

fn format_rate_short(bytes_per_sec: f64) -> String {
    let b = if bytes_per_sec.is_finite() && bytes_per_sec > 0.0 { bytes_per_sec } else { 0.0 };
    if b >= 1_073_741_824.0 {
        format!("{:.1}G/s", b / 1_073_741_824.0)
    } else if b >= 1_048_576.0 {
        format!("{:.1}M/s", b / 1_048_576.0)
    } else if b >= 1_024.0 {
        format!("{:.0}K/s", b / 1_024.0)
    } else {
        format!("{:.0}B/s", b)
    }
}

fn render_pill_svg(label_raw: &str, status_raw: &str, dot_color: &str, light_theme: bool) -> String {
    let label_trimmed: String = label_raw.trim().chars().take(36).collect();
    let label_clean = if label_trimmed.is_empty() { "RustProbe" } else { label_trimmed.as_str() };
    let left_w = svg_text_width(label_clean).saturating_add(24).max(56);
    let right_w = svg_text_width(status_raw).saturating_add(34).max(80);
    let total_w = left_w + right_w;

    let (bg_a, bg_b, right_bg, border, text_main, text_sub) = if light_theme {
        ("#ffffff", "#f8fafc", "#f1f5f9", "#cbd5e1", "#0f172a", "#334155")
    } else {
        ("#0f172a", "#1e293b", "#111827", "#334155", "#f8fafc", "#cbd5e1")
    };

    let label_xml = svg_escape(label_clean);
    let status_xml = svg_escape(status_raw);
    let dot_x = left_w + 13;
    let status_x = left_w + 23;

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="{total_w}" height="28" viewBox="0 0 {total_w} 28" role="img" aria-label="{label_xml}: {status_xml}"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="{bg_a}"/><stop offset="100%" stop-color="{bg_b}"/></linearGradient><clipPath id="r"><rect width="{total_w}" height="28" rx="7"/></clipPath></defs><g clip-path="url(#r)"><rect width="{left_w}" height="28" fill="url(#bg)"/><rect x="{left_w}" width="{right_w}" height="28" fill="{right_bg}"/><line x1="{left_w}" y1="0" x2="{left_w}" y2="28" stroke="{border}" stroke-width="1"/></g><rect x="0.5" y="0.5" width="{border_w}" height="27" rx="6.5" fill="none" stroke="{border}"/><g font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif" font-size="11.5" font-weight="600"><text x="12" y="18" fill="{text_sub}">{label_xml}</text><circle cx="{dot_x}" cy="14" r="4" fill="{dot_color}"/><text x="{status_x}" y="18" fill="{text_main}">{status_xml}</text></g></svg>"##,
        border_w = total_w - 1,
    )
}

fn svg_response(svg: String) -> Response {
    cors_public((
        [
            (header::CONTENT_TYPE, "image/svg+xml; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=15"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        svg,
    ))
}

/// `GET /api/badge/summary.svg?theme=dark|light&label=...`
pub async fn badge_summary(
    State(app): State<Shared>,
    Query(query): Query<BadgeQuery>,
) -> Response {
    if !app.public_page() {
        return cors_public(answer(StatusCode::NOT_FOUND, "请求的内容不存在"));
    }
    let light = query.theme.as_deref().is_some_and(|t| t.eq_ignore_ascii_case("light"));
    let default_label = app
        .db
        .get("site_name")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "RustProbe".to_owned());
    let label = query.label.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or(&default_label);

    let built = with_visible_nodes(&app, false, |views| {
        let total = views.len();
        let mut online = 0usize;
        let mut sla_sum = 0.0f64;
        let mut sla_cnt = 0usize;
        let mut rx_rate = 0.0f64;
        let mut tx_rate = 0.0f64;
        for v in views {
            if v.online {
                online += 1;
            }
            if let Some(s) = v.sla_30d {
                sla_sum += s;
                sla_cnt += 1;
            }
            if let Some(m) = &v.metrics {
                if let Some(rx) = m.report.figure("net_rx").and_then(serde_json::Number::as_f64) {
                    rx_rate += rx;
                }
                if let Some(tx) = m.report.figure("net_tx").and_then(serde_json::Number::as_f64) {
                    tx_rate += tx;
                }
            }
        }
        let sla_part = if sla_cnt > 0 {
            format!("SLA {:.2}%", sla_sum / sla_cnt as f64)
        } else {
            "SLA --".to_owned()
        };
        let status = format!(
            "在线 {online}/{total} · {sla_part} · ↓{} ↑{}",
            format_rate_short(rx_rate),
            format_rate_short(tx_rate),
        );
        let dot = if total == 0 {
            "#94a3b8"
        } else if online == total {
            "#10b981"
        } else if online > 0 {
            "#f59e0b"
        } else {
            "#ef4444"
        };
        render_pill_svg(label, &status, dot, light)
    });

    match built {
        Ok(svg) => svg_response(svg),
        Err(e) => cors_public(fail(e)),
    }
}

/// `GET /api/badge/node/{id}.svg?theme=dark|light&label=...`
pub async fn badge_node(
    State(app): State<Shared>,
    Path(tail): Path<String>,
    Query(query): Query<BadgeQuery>,
) -> Response {
    if !app.public_page() {
        return cors_public(answer(StatusCode::NOT_FOUND, "请求的内容不存在"));
    }
    let Some(id) = tail.strip_suffix(".svg").and_then(|s| s.parse::<i64>().ok()) else {
        return cors_public(answer(StatusCode::NOT_FOUND, "请求的内容不存在"));
    };
    let node = match app.db.node(id) {
        Ok(Some(n)) if n.public => n,
        Ok(_) => return cors_public(answer(StatusCode::NOT_FOUND, "请求的内容不存在")),
        Err(e) => return cors_public(fail(e)),
    };

    let light = query.theme.as_deref().is_some_and(|t| t.eq_ignore_ascii_case("light"));
    let now = Utc::now();
    let hub = app.db.hub_zone();
    let sla = sla_for_nodes(&app, now, &hub).get(&id).and_then(|s| s.0);
    let country = if node.country_pin.is_empty() { &node.country } else { &node.country_pin };
    let auto_label = if country.is_empty() {
        node.name.clone()
    } else {
        format!("[{country}] {}", node.name)
    };
    let label = query.label.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or(&auto_label);

    let (online, cpu_pct, mem_pct) = {
        let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
        if let Some(agent) = agents.get(&id) {
            let cpu = agent
                .metrics
                .as_ref()
                .and_then(|r| r.figure("cpu"))
                .and_then(serde_json::Number::as_f64);
            let mem = agent.metrics.as_ref().and_then(|r| {
                let used = r.figure("mem_used")?.as_f64()?;
                let total = r
                    .figure("mem_total")
                    .and_then(serde_json::Number::as_f64)
                    .or_else(|| (node.mem_total > 0).then_some(node.mem_total as f64))?;
                (total > 0.0).then_some(used * 100.0 / total)
            });
            (true, cpu, mem)
        } else {
            (false, None, None)
        }
    };

    let muted = node.mute_until > now.timestamp();
    let sla_str = sla.map(|s| format!(" · SLA {s:.1}%")).unwrap_or_default();
    let (dot, status) = if muted {
        let mut s = "维护中".to_owned();
        if online {
            if let Some(c) = cpu_pct {
                s.push_str(&format!(" · CPU {c:.0}%"));
            }
        }
        s.push_str(&sla_str);
        ("#06b6d4", s)
    } else if online {
        let mut s = "在线".to_owned();
        if let Some(c) = cpu_pct {
            s.push_str(&format!(" · CPU {c:.0}%"));
        }
        if let Some(m) = mem_pct {
            s.push_str(&format!(" · 内存 {m:.0}%"));
        }
        s.push_str(&sla_str);
        ("#10b981", s)
    } else {
        ("#ef4444", format!("离线{sla_str}"))
    };

    svg_response(render_pill_svg(label, &status, dot, light))
}

/// The window a chart request is answered with: `hours` back from `now`,
/// widened to the point boundary at or before that.
///
/// The width is capped by the retention window alone, the same for every
/// caller, because no width costs more than the week: up to `DETAIL_DAYS` a
/// request reads minute rows, 10,080 per series at most, and past it hourly
/// rows, 8,760 per series at a year, with the minute rows not yet folded, which
/// `Db::metrics` bounds to the newest week. The scan is what a request costs --
/// the thinning below bounds the response, not the rows read -- so a width
/// reading more than the week would need a lower ceiling for anonymous callers.
///
/// Thinning exists for what the screen cannot draw rather than as a convention:
/// where the samples fit, every one is sent. A chart of a hundred points reads
/// as a hundred samples taken, which for a probe is a claim about the network.
/// Whole minutes, matching the grid the metric rows sit on, and whole hours
/// past the week, so that no hourly row straddles two points.
///
/// `points` is what the caller reports it can draw, and can only lower the
/// budget: `SAMPLES` is the hub's ceiling rather than the caller's, set at a day
/// of minutes so the day's probe window returns intact.
// ponytail: the budget is per series, so a response is SAMPLES × (1 + probes) --
// bounded by how many probes the admin created, not by the caller. Four probes
// at a day is ~90 kB gzipped; if that list ever grows long, scale SAMPLES by
// the probe count.
fn span(hours: i64, points: Option<i64>, now: i64) -> db::Span {
    const SAMPLES: i64 = 1_440;
    let budget = points.unwrap_or(SAMPLES).clamp(60, SAMPLES);
    let hourly = hours > db::DETAIL_DAYS * 24;
    let unit = if hourly { 3_600 } else { 60 };
    // Rounded up, or the budget would not be one: a window that does not divide
    // evenly would keep the finer step and exceed it. `i64::div_ceil` is still
    // unstable, and both operands are positive here.
    let step = unit * ((hours * 3_600 / unit + budget - 1) / budget).max(1);
    // Rows are bucketed by `ts / step` from the epoch, and a window opening
    // partway through a bucket would leave its first point short of the
    // `step / 60` minutes a whole one holds.
    db::Span { since: (now - hours * 3_600).div_euclid(step) * step, step, hourly }
}

/// Guards a per-node read: the panel sees everything, while the public page sees
/// only nodes explicitly published. `full` is the caller's own `authed`, passed
/// in because the handler also needs it for the window ceiling.
fn readable(app: &App, full: bool, id: i64) -> bool {
    full || (app.public_page() && app.db.node(id).ok().flatten().is_some_and(|n| n.public))
}

fn readable_by(app: &App, viewer: Option<&ViewerUser>, id: i64) -> bool {
    match viewer {
        Some(ViewerUser(meta)) if meta.role != "admin" => {
            app.db.node(id).ok().flatten().is_some_and(|n| meta.allows_group(&n.group))
        }
        other => readable(app, other.is_some(), id),
    }
}

/// Per-connection read buffer for both WebSocket surfaces. The 128 KiB default
/// would be tens of megabytes across a few hundred agents, for frames a few
/// hundred bytes long.
pub const SOCKET_BUFFER: usize = 4 * 1024;

/// Largest frame either socket accepts, matching the 64 KiB cap on the HTTP
/// body. That limit is a tower layer and never applies here, where the default
/// ceiling is 64 MiB -- reachable with a node's own token, for content that is
/// stored and then served to every viewer of the public page.
pub const MAX_FRAME: usize = 64 * 1024;

/// How long one rendered snapshot is reused. Just under the push interval, so
/// every tick rebuilds once and no viewer receives a stale frame twice.
const SNAPSHOT_TTL_MS: i64 = 1_900;

/// One audience's node list, as every browser stream and `/api/nodes` send it.
#[derive(Clone, Default)]
pub struct Frame {
    /// The millisecond it was built.
    at: i64,
    json: Utf8Bytes,
    /// `json` gzipped, made by the first stream or `/api/nodes` request that asks for it.
    gzip: Option<axum::body::Bytes>,
    /// Pre-hashed delta view shared across `?delta=1` subscribers for `SNAPSHOT_TTL_MS`.
    delta: Option<std::sync::Arc<DeltaSnapshot>>,
}

fn read_snapshot(app: &App) -> std::sync::RwLockReadGuard<'_, [Frame; 2]> {
    match app.snapshot.try_read() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            let wait = || app.snapshot.read().unwrap_or_else(|e| e.into_inner());
            match tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor()) {
                Ok(tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(wait),
                _ => wait(),
            }
        }
    }
}

fn write_snapshot(app: &App) -> std::sync::RwLockWriteGuard<'_, [Frame; 2]> {
    match app.snapshot.try_write() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            let wait = || app.snapshot.write().unwrap_or_else(|e| e.into_inner());
            match tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor()) {
                Ok(tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(wait),
                _ => wait(),
            }
        }
    }
}

/// Monotonic generation bumped on every [`invalidate_snapshot`] so an in-flight
/// lock-free snapshot/delta builder never publishes stale pre-invalidation data.
static SNAPSHOT_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn ensure_fresh_frame<T>(app: &App, full: bool, need_gzip: bool, read: impl FnOnce(&Frame) -> T) -> T {
    static SNAP_BUILD: [std::sync::Mutex<()>; 2] =
        [std::sync::Mutex::new(()), std::sync::Mutex::new(())];
    let slot = usize::from(full);
    let now = Utc::now().timestamp_millis();
    {
        let cache = read_snapshot(app);
        let frame = &cache[slot];
        let fresh = (0..SNAPSHOT_TTL_MS).contains(&now.saturating_sub(frame.at));
        if fresh && (!need_gzip || frame.gzip.is_some()) {
            return read(frame);
        }
    }
    // Build JSON and gzip outside the snapshot write lock so concurrent readers never stall.
    let _build = lock_sync(&SNAP_BUILD[slot]);
    let mut resolved: Option<Frame> = None;
    for attempt in 0..2 {
        let gen_before = SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire);
        let now = Utc::now().timestamp_millis();
        let existing = {
            let cache = read_snapshot(app);
            let frame = &cache[slot];
            let fresh = (0..SNAPSHOT_TTL_MS).contains(&now.saturating_sub(frame.at));
            if fresh && (!need_gzip || frame.gzip.is_some()) {
                resolved = Some(frame.clone());
                break;
            }
            fresh.then(|| frame.json.clone())
        };
        let rebuilt = existing.is_none();
        let json: Utf8Bytes = match existing {
            Some(cached) => cached,
            None => {
                #[derive(serde::Serialize)]
                struct Snapshot<'a, 'b> {
                    admin: bool,
                    nodes: &'a [NodeView<'b>],
                }
                let build = |nodes: &[NodeView<'_>]| serde_json::to_string(&Snapshot { admin: full, nodes });
                with_visible_nodes(app, full, build)
                    .unwrap_or_else(|_| build(&[]))
                    .unwrap_or_default()
                    .into()
            }
        };
        let gzip: Option<axum::body::Bytes> = if need_gzip {
            let mut packed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            let _ = std::io::Write::write_all(&mut packed, json.as_bytes());
            Some(packed.finish().unwrap_or_default().into())
        } else {
            None
        };
        let mut cache = write_snapshot(app);
        if SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire) == gen_before {
            let frame = &mut cache[slot];
            if rebuilt {
                frame.at = now;
                frame.json = json;
                frame.gzip = gzip;
            } else if gzip.is_some() {
                frame.gzip = gzip;
            }
            resolved = Some(frame.clone());
            break;
        }
        drop(cache);
        if attempt == 1 {
            resolved = Some(Frame { at: 0, json, gzip, delta: None });
        }
    }
    read(&resolved.unwrap_or_default())
}

fn live_snapshot(app: &App, full: bool) -> Utf8Bytes {
    ensure_fresh_frame(app, full, false, |frame| frame.json.clone())
}

/// Whether `Accept-Encoding` lists `coding` with a nonzero weight (`x-gzip`
/// counting as gzip). Weights are not otherwise compared: browsers give none.
/// A wildcard is not read as either coding: browsers name both, and any other
/// request is still compressed by the compression layer.
pub(crate) fn accepts(headers: &HeaderMap, coding: &str) -> bool {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|offered| {
            let mut parts = offered.split(';').map(str::trim);
            let name = parts.next().unwrap_or_default();
            let weight = parts
                .find_map(|p| p.strip_prefix("q=").or_else(|| p.strip_prefix("Q=")))
                .map_or(1.0, |q| q.parse::<f32>().unwrap_or(0.0));
            let gzip_alias = coding == "gzip" && name.eq_ignore_ascii_case("x-gzip");
            (name.eq_ignore_ascii_case(coding) || gzip_alias) && weight > 0.0
        })
}

fn live_gzip_for(app: &App, full: bool) -> axum::body::Bytes {
    ensure_fresh_frame(app, full, true, |frame| frame.gzip.clone().unwrap_or_default())
}

fn live_gzip(app: &App) -> axum::body::Bytes {
    live_gzip_for(app, false)
}

/// Drops the cached frames so the next push rebuilds. Without it a node just
/// added in the panel would disappear from the list until the frame expires.
pub(crate) fn invalidate_snapshot(app: &App) {
    SNAPSHOT_GEN.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    if let Ok(mut scopes) = app.scoped_frames.write() {
        scopes.clear();
    }
    for frame in write_snapshot(app).iter_mut() {
        frame.at = 0;
        frame.delta = None;
    }
    if let Ok(mut sla) = app.sla_cache.write() {
        sla.at_sec = 0;
        sla.diag_at_sec = 0;
    }
}

/// What one tick of a browser stream may send: the admin frame while the session
/// that opened it remains live, the public frame while the status page remains
/// open to anonymous callers, and nothing once either ceases to hold.
fn stream_audience(app: &App, session: Option<&str>) -> Option<bool> {
    match session {
        Some(hash) => app.db.session_meta(hash).map(|m| m.role == "admin"),
        None => app.public_page().then_some(false),
    }
}

#[derive(Clone, PartialEq, Eq)]
enum LiveAudience {
    Public,
    Admin,
    Scoped(db::SessionMeta),
}

fn resolve_live_audience(app: &App, session: Option<&str>) -> Option<LiveAudience> {
    match session {
        Some(hash) => {
            let meta = app.db.session_meta(hash)?;
            if meta.role == "admin" {
                Some(LiveAudience::Admin)
            } else {
                Some(LiveAudience::Scoped(meta))
            }
        }
        None => stream_audience(app, None).map(|_| LiveAudience::Public),
    }
}

#[derive(Deserialize, Default)]
pub struct Stream {
    /// Present for each public frame gzipped, in a binary message; the admin
    /// frame stays text. Without it frames are text, which every theme written
    /// before it reads.
    gzip: Option<String>,
    /// When set (`delta=1`), streams an initial `snapshot` frame followed by
    /// incremental 2-second `delta` frames omitting unchanged static/slow node
    /// payloads.
    delta: Option<String>,
}

const PUBLIC_STREAMS: usize = 1000;
static PUBLIC_STREAM_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(PUBLIC_STREAMS);

const SEND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

const AUTH_STREAMS: usize = 128;
const STREAMS_PER_USER: usize = 8;
static AUTH_STREAM_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(AUTH_STREAMS);

fn account_streams() -> &'static std::sync::Mutex<std::collections::HashMap<i64, usize>> {
    static COUNTS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<i64, usize>>> =
        std::sync::OnceLock::new();
    COUNTS.get_or_init(Default::default)
}

struct StreamSlot {
    _permit: tokio::sync::SemaphorePermit<'static>,
    user_id: Option<i64>,
}

impl Drop for StreamSlot {
    fn drop(&mut self) {
        if let Some(id) = self.user_id {
            let mut users = crate::db::lock(account_streams());
            if let Some(count) = users.get_mut(&id) {
                *count -= 1;
                if *count == 0 {
                    users.remove(&id);
                }
            }
        }
    }
}

fn stream_slot(user_id: Option<i64>) -> Result<StreamSlot, ()> {
    let gate = if user_id.is_some() { &AUTH_STREAM_GATE } else { &PUBLIC_STREAM_GATE };
    let permit = gate.try_acquire().map_err(|_| ())?;
    if let Some(id) = user_id {
        let mut users = crate::db::lock(account_streams());
        let count = users.entry(id).or_default();
        if *count >= STREAMS_PER_USER {
            return Err(());
        }
        *count += 1;
    }
    Ok(StreamSlot { _permit: permit, user_id })
}

fn stream_viewer(app: &App, headers: &HeaderMap) -> Option<Option<String>> {
    let session = current_session(headers)
        .filter(|_| !from_other_origin(headers))
        .filter(|hash| app.db.session_valid(hash));
    (session.is_some() || app.public_page()).then_some(session)
}

pub async fn live_ws(
    State(app): State<Shared>,
    headers: HeaderMap,
    Query(stream): Query<Stream>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let Some(session) = stream_viewer(&app, &headers) else {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    };
    let user_id = match session.as_deref() {
        Some(hash) => match app.db.session_meta(hash) {
            Some(meta) => Some(meta.user_id),
            None => return answer(StatusCode::UNAUTHORIZED, "需要登录后查看"),
        },
        None => None,
    };
    let Ok(slot) = stream_slot(user_id) else {
        return cors_public(answer(StatusCode::SERVICE_UNAVAILABLE, "同时在线的访客太多，请稍后再试"));
    };
    let is_public = session.is_none();
    let use_gzip = stream.gzip.is_some();
    let use_delta = stream
        .delta
        .as_deref()
        .is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"));
    let res = upgrade.read_buffer_size(SOCKET_BUFFER).max_message_size(MAX_FRAME).on_upgrade(
        move |socket| async move {
            // Held until the stream ends.
            let _slot = slot;
            if use_delta {
                stream_live_delta(app, socket, session, use_gzip).await
            } else {
                stream_live(app, socket, session, use_gzip).await
            }
        },
    );
    if is_public { cors_public(res) } else { res }
}

fn subscribe_live(app: &Shared) -> tokio::sync::watch::Receiver<u64> {
    let rx = app.live_tick.subscribe();
    if app
        .live_running
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        )
        .is_ok()
    {
        let hub = app.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(2));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if hub.live_tick.receiver_count() == 0 {
                    hub.live_running.store(false, std::sync::atomic::Ordering::Release);
                    if hub.live_tick.receiver_count() == 0 {
                        break;
                    }
                    if hub
                        .live_running
                        .compare_exchange(
                            false,
                            true,
                            std::sync::atomic::Ordering::AcqRel,
                            std::sync::atomic::Ordering::Acquire,
                        )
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

async fn stream_live(app: Shared, mut socket: WebSocket, session: Option<String>, gzip: bool) {
    let mut rx = subscribe_live(&app);
    let mut first = true;
    loop {
        if first {
            first = false;
        } else {
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
                inbound = socket.recv() => match inbound {
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                },
            }
        }
        let Some(audience) = resolve_live_audience(&app, session.as_deref()) else { break };
        let frame = match audience {
            LiveAudience::Public => {
                if gzip {
                    Message::Binary(live_gzip_for(&app, false))
                } else {
                    Message::Text(live_snapshot(&app, false))
                }
            }
            LiveAudience::Admin => {
                if gzip {
                    Message::Binary(live_gzip_for(&app, true))
                } else {
                    Message::Text(live_snapshot(&app, true))
                }
            }
            LiveAudience::Scoped(meta) => {
                let frame = scoped_snapshot(&app, &meta, gzip);
                match frame.gzip.filter(|_| gzip) {
                    Some(packed) => Message::Binary(packed),
                    None => Message::Text(frame.json),
                }
            }
        };
        if !matches!(tokio::time::timeout(SEND_TIMEOUT, socket.send(frame)).await, Ok(Ok(()))) {
            break;
        }
    }
}

/// Zero-allocation 64-bit FNV-1a streaming hasher implementing `std::io::Write`.
struct Fnv1a(u64);

impl Default for Fnv1a {
    fn default() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }
}

impl std::io::Write for Fnv1a {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        for &b in buf {
            self.0 ^= u64::from(b);
            self.0 = self.0.wrapping_mul(0x0100_0000_01b3);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(Serialize, Default)]
struct DeltaFast<'a> {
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

impl<'a> DeltaFast<'a> {
    fn from_report(r: &'a agent_ws::Report) -> Self {
        Self {
            cpu: r.figure("cpu"),
            disk_used: r.figure("disk_used"),
            mem_used: r.figure("mem_used"),
            net_rx: r.figure("net_rx"),
            net_tx: r.figure("net_tx"),
            procs: r.figure("procs"),
            swap_used: r.figure("swap_used"),
            tcp: r.figure("tcp"),
            temp: r.figure("temp"),
            udp: r.figure("udp"),
            uptime: r.figure("uptime"),
        }
    }
}

#[derive(Serialize)]
struct SlowMetricsDigest<'a> {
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

fn node_delta_hashes(v: &NodeView<'_>) -> (u64, u64) {
    #[derive(Serialize)]
    struct SlowView<'a, 'b> {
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
        slow_metrics: Option<SlowMetricsDigest<'b>>,
    }

    #[derive(Serialize)]
    struct FastView<'a> {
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
        fast: Option<DeltaFast<'a>>,
    }

    let slow_metrics = v.metrics.as_ref().map(|mv| {
        let r = mv.report;
        SlowMetricsDigest {
            iface: mv.full.then(|| r.iface()).flatten(),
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
            ssh_status: mv.full.then(|| r.ssh_status()).flatten(),
            unlocks: r.unlocks(),
            ups: r.ups(),
            zfs: r.zfs(),
        }
    });

    let mut slow_hasher = Fnv1a::default();
    let _ = serde_json::to_writer(
        &mut slow_hasher,
        &SlowView {
            addresses: &v.addresses,
            agent_version: v.agent_version,
            arch: v.arch,
            billing_cycle: v.billing_cycle,
            billing_timezone: v.billing_timezone,
            country: v.country,
            country_auto: v.country_auto,
            country_pin: v.country_pin,
            cpu_cores: v.cpu_cores,
            cpu_name: v.cpu_name,
            currency: v.currency,
            disk_total: v.disk_total,
            expires_at: v.expires_at,
            expires_in: v.expires_in,
            group: v.group,
            hostname: v.hostname,
            id: v.id,
            interval: v.interval,
            ip: v.ip,
            ip_rir_country: v.ip_rir_country,
            ipv4: v.ipv4,
            ipv4_auto: v.ipv4_auto,
            ipv4_pin: v.ipv4_pin,
            ipv6: v.ipv6,
            ipv6_auto: v.ipv6_auto,
            ipv6_pin: v.ipv6_pin,
            kernel: v.kernel,
            mem_total: v.mem_total,
            month_start: v.month_start,
            mute_until: v.mute_until,
            name: v.name,
            net_diag: v.net_diag,
            notify: v.notify,
            online: v.online,
            os: v.os,
            price: v.price,
            probe_extra: v.probe_extra,
            public: v.public,
            public_remark: v.public_remark,
            rbl_hits: &v.rbl_hits,
            remark: v.remark,
            sla_30d: v.sla_30d,
            sort: v.sort,
            swap_total: v.swap_total,
            traffic_base: v.traffic_base,
            traffic_limit: v.traffic_limit,
            traffic_mode: v.traffic_mode,
            traffic_reset_day: v.traffic_reset_day,
            traffic_reset_time: v.traffic_reset_time,
            uptime_bars: v.uptime_bars,
            virt: v.virt,
            watch_targets: v.watch_targets,
            slow_metrics,
        },
    );

    let mut fast_hasher = Fnv1a::default();
    let _ = serde_json::to_writer(
        &mut fast_hasher,
        &FastView {
            online: v.online,
            last_seen: v.last_seen,
            mute_until: v.mute_until,
            day_rx: v.day_rx,
            day_tx: v.day_tx,
            month_rx: v.month_rx,
            month_tx: v.month_tx,
            month_used: v.month_used,
            total_rx: v.total_rx,
            total_tx: v.total_tx,
            fast: v.metrics.as_ref().map(|mv| DeltaFast::from_report(mv.report)),
        },
    );
    (slow_hasher.0, fast_hasher.0)
}

#[derive(Default)]
struct DeltaState {
    initialized: bool,
    nodes: std::collections::HashMap<i64, (u64, u64)>,
    incidents_hash: u64,
}

#[cfg(test)]
fn build_delta_frame_from_views(
    views: &[NodeView<'_>],
    incidents: &[db::IncidentRow],
    inc_hash: u64,
    now_ts: i64,
    admin: bool,
    state: &mut DeltaState,
) -> String {
    if !state.initialized {
        state.initialized = true;
        state.nodes.clear();
        for v in views {
            state.nodes.insert(v.id, node_delta_hashes(v));
        }
        state.incidents_hash = inc_hash;
        #[derive(Serialize)]
        struct SnapshotMsg<'a, 'b> {
            #[serde(rename = "type")]
            kind: &'static str,
            admin: bool,
            nodes: &'a [NodeView<'b>],
            incidents: &'a [db::IncidentRow],
        }
        return serde_json::to_string(&SnapshotMsg {
            kind: "snapshot",
            admin,
            nodes: views,
            incidents,
        })
        .unwrap_or_default();
    }

    #[derive(Serialize)]
    struct DeltaUpsert<'a, 'b> {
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
        fast: Option<DeltaFast<'b>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        node: Option<&'a NodeView<'b>>,
    }

    #[derive(Serialize)]
    struct DeltaMsg<'a, 'b> {
        #[serde(rename = "type")]
        kind: &'static str,
        admin: bool,
        ts: i64,
        upserts: Vec<DeltaUpsert<'a, 'b>>,
        removed: Vec<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        incidents: Option<&'a [db::IncidentRow]>,
    }

    let mut next_map = std::collections::HashMap::with_capacity(views.len());
    let mut upserts = Vec::new();
    for v in views {
        let (slow_h, fast_h) = node_delta_hashes(v);
        next_map.insert(v.id, (slow_h, fast_h));
        match state.nodes.get(&v.id).copied() {
            Some((prev_slow, prev_fast)) if prev_slow == slow_h && prev_fast == fast_h => {}
            prev => {
                let include_full_node = prev.is_none_or(|(prev_slow, _)| prev_slow != slow_h);
                upserts.push(DeltaUpsert {
                    id: v.id,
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
                    fast: v.metrics.as_ref().map(|mv| DeltaFast::from_report(mv.report)),
                    node: include_full_node.then_some(v),
                });
            }
        }
    }

    let mut removed: Vec<i64> = state
        .nodes
        .keys()
        .copied()
        .filter(|id| !next_map.contains_key(id))
        .collect();
    removed.sort_unstable();
    state.nodes = next_map;

    let inc_changed = state.incidents_hash != inc_hash;
    state.incidents_hash = inc_hash;

    serde_json::to_string(&DeltaMsg {
        kind: "delta",
        admin,
        ts: now_ts,
        upserts,
        removed,
        incidents: inc_changed.then_some(incidents),
    })
    .unwrap_or_default()
}

#[cfg(test)]
fn build_delta_frame(app: &App, full: bool, state: &mut DeltaState) -> String {
    let now_ts = Utc::now().timestamp();
    let incidents = app.db.public_incidents(None, now_ts).unwrap_or_default();
    let mut inc_hasher = Fnv1a::default();
    let _ = serde_json::to_writer(&mut inc_hasher, &incidents);
    let inc_hash = inc_hasher.0;

    with_visible_nodes(app, full, |views| {
        build_delta_frame_from_views(views, &incidents, inc_hash, now_ts, full, state)
    })
    .unwrap_or_default()
}

struct DeltaNodeSnap {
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
    fast_raw: Option<Box<serde_json::value::RawValue>>,
    node_raw: Option<Box<serde_json::value::RawValue>>,
}

struct DeltaSnapshot {
    at_ms: i64,
    ts: i64,
    admin: bool,
    inc_hash: u64,
    incidents_raw: Option<Box<serde_json::value::RawValue>>,
    snapshot_json: String,
    nodes: Vec<DeltaNodeSnap>,
}

fn build_delta_snapshot_from_views(
    views: &[NodeView<'_>],
    incidents: &[db::IncidentRow],
    inc_hash: u64,
    incidents_raw: Option<Box<serde_json::value::RawValue>>,
    now_ms: i64,
    now_ts: i64,
    admin: bool,
) -> std::sync::Arc<DeltaSnapshot> {
    #[derive(Serialize)]
    struct SnapshotMsg<'a, 'b> {
        #[serde(rename = "type")]
        kind: &'static str,
        admin: bool,
        nodes: &'a [NodeView<'b>],
        incidents: &'a [db::IncidentRow],
    }
    let snapshot_json = serde_json::to_string(&SnapshotMsg {
        kind: "snapshot",
        admin,
        nodes: views,
        incidents,
    })
    .unwrap_or_default();
    let nodes = views
        .iter()
        .map(|v| {
            let (slow_h, fast_h) = node_delta_hashes(v);
            let fast_raw = v
                .metrics
                .as_ref()
                .and_then(|mv| serde_json::value::to_raw_value(&DeltaFast::from_report(mv.report)).ok());
            let node_raw = serde_json::value::to_raw_value(v).ok();
            DeltaNodeSnap {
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
    std::sync::Arc::new(DeltaSnapshot {
        at_ms: now_ms,
        ts: now_ts,
        admin,
        inc_hash,
        incidents_raw,
        snapshot_json,
        nodes,
    })
}

fn empty_delta_snapshot(now_ms: i64, now_ts: i64, admin: bool, inc_hash: u64) -> std::sync::Arc<DeltaSnapshot> {
    std::sync::Arc::new(DeltaSnapshot {
        at_ms: now_ms,
        ts: now_ts,
        admin,
        inc_hash,
        incidents_raw: None,
        snapshot_json: String::new(),
        nodes: Vec::new(),
    })
}

fn ensure_fresh_delta(app: &App, full: bool) -> std::sync::Arc<DeltaSnapshot> {
    static DELTA_BUILD: [std::sync::Mutex<()>; 2] =
        [std::sync::Mutex::new(()), std::sync::Mutex::new(())];
    let slot = usize::from(full);
    let now_ms = Utc::now().timestamp_millis();
    if let Some(snap) = &read_snapshot(app)[slot].delta {
        if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
            return snap.clone();
        }
    }
    let _build = lock_sync(&DELTA_BUILD[slot]);
    for attempt in 0..2 {
        let gen_before = SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire);
        let now_ms = Utc::now().timestamp_millis();
        if let Some(snap) = &read_snapshot(app)[slot].delta {
            if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
                return snap.clone();
            }
        }
        let now_ts = Utc::now().timestamp();
        let incidents = app.db.public_incidents(None, now_ts).unwrap_or_default();
        let mut inc_hasher = Fnv1a::default();
        let _ = serde_json::to_writer(&mut inc_hasher, &incidents);
        let inc_hash = inc_hasher.0;
        let incidents_raw = serde_json::value::to_raw_value(&incidents).ok();
        let snap = with_visible_nodes(app, full, |views| {
            build_delta_snapshot_from_views(views, &incidents, inc_hash, incidents_raw, now_ms, now_ts, full)
        })
        .unwrap_or_else(|_| empty_delta_snapshot(now_ms, now_ts, full, inc_hash));
        let mut cache = write_snapshot(app);
        if SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire) == gen_before {
            if !snap.snapshot_json.is_empty() {
                cache[slot].delta = Some(snap.clone());
            }
            return snap;
        }
        drop(cache);
        if attempt == 1 {
            return snap;
        }
    }
    empty_delta_snapshot(now_ms, Utc::now().timestamp(), full, 0)
}

fn ensure_fresh_scoped_delta(app: &App, meta: &db::SessionMeta) -> std::sync::Arc<DeltaSnapshot> {
    static SCOPED_DELTA_BUILD: [std::sync::Mutex<()>; 16] = [const { std::sync::Mutex::new(()) }; 16];
    let key = scoped_cache_key(meta);
    let now_ms = Utc::now().timestamp_millis();
    {
        let frames = app.scoped_frames.read().unwrap_or_else(|e| e.into_inner());
        if let Some(snap) = frames.get(&key).and_then(|f| f.delta.as_ref()) {
            if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
                return snap.clone();
            }
        }
    }
    let mut kh = Fnv1a::default();
    let _ = std::io::Write::write_all(&mut kh, key.as_bytes());
    let _build = lock_sync(&SCOPED_DELTA_BUILD[(kh.0 as usize) & 15]);
    for attempt in 0..2 {
        let gen_before = SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire);
        let now_ms = Utc::now().timestamp_millis();
        {
            let frames = app.scoped_frames.read().unwrap_or_else(|e| e.into_inner());
            if let Some(snap) = frames.get(&key).and_then(|f| f.delta.as_ref()) {
                if (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(snap.at_ms)) {
                    return snap.clone();
                }
            }
        }
        let now_ts = Utc::now().timestamp();
        let incidents = app.db.public_incidents(None, now_ts).unwrap_or_default();
        let mut inc_hasher = Fnv1a::default();
        let _ = serde_json::to_writer(&mut inc_hasher, &incidents);
        let inc_hash = inc_hasher.0;
        let incidents_raw = serde_json::value::to_raw_value(&incidents).ok();
        let snap = with_scoped_nodes(app, meta, |views| {
            build_delta_snapshot_from_views(views, &incidents, inc_hash, incidents_raw, now_ms, now_ts, false)
        })
        .unwrap_or_else(|_| empty_delta_snapshot(now_ms, now_ts, false, inc_hash));
        let mut frames = app.scoped_frames.write().unwrap_or_else(|e| e.into_inner());
        if SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire) == gen_before {
            if !snap.snapshot_json.is_empty() {
                if frames.len() >= 64 && !frames.contains_key(&key) {
                    frames.retain(|_, f| {
                        (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(f.at))
                            || f.delta
                                .as_ref()
                                .is_some_and(|d| (0..SNAPSHOT_TTL_MS).contains(&now_ms.saturating_sub(d.at_ms)))
                    });
                    if frames.len() >= 64 {
                        frames.clear();
                    }
                }
                frames.entry(key).or_default().delta = Some(snap.clone());
            }
            return snap;
        }
        drop(frames);
        if attempt == 1 {
            return snap;
        }
    }
    empty_delta_snapshot(now_ms, Utc::now().timestamp(), false, 0)
}

fn render_delta_from_snapshot(snap: &DeltaSnapshot, state: &mut DeltaState) -> String {
    if snap.snapshot_json.is_empty() {
        return String::new();
    }
    if !state.initialized {
        state.initialized = true;
        state.nodes.clear();
        for n in &snap.nodes {
            state.nodes.insert(n.id, (n.slow_h, n.fast_h));
        }
        state.incidents_hash = snap.inc_hash;
        return snap.snapshot_json.clone();
    }

    #[derive(Serialize)]
    struct CachedDeltaUpsert<'a> {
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
        fast: Option<&'a serde_json::value::RawValue>,
        #[serde(skip_serializing_if = "Option::is_none")]
        node: Option<&'a serde_json::value::RawValue>,
    }

    #[derive(Serialize)]
    struct CachedDeltaMsg<'a> {
        #[serde(rename = "type")]
        kind: &'static str,
        admin: bool,
        ts: i64,
        upserts: Vec<CachedDeltaUpsert<'a>>,
        removed: Vec<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        incidents: Option<&'a serde_json::value::RawValue>,
    }

    let mut next_map = std::collections::HashMap::with_capacity(snap.nodes.len());
    let mut upserts = Vec::new();
    for n in &snap.nodes {
        next_map.insert(n.id, (n.slow_h, n.fast_h));
        match state.nodes.get(&n.id).copied() {
            Some((prev_slow, prev_fast)) if prev_slow == n.slow_h && prev_fast == n.fast_h => {}
            prev => {
                let include_full_node = prev.is_none_or(|(prev_slow, _)| prev_slow != n.slow_h);
                upserts.push(CachedDeltaUpsert {
                    id: n.id,
                    online: n.online,
                    last_seen: n.last_seen,
                    last_seen_ago: n.last_seen_ago,
                    mute_until: n.mute_until,
                    day_rx: n.day_rx,
                    day_tx: n.day_tx,
                    month_rx: n.month_rx,
                    month_tx: n.month_tx,
                    month_used: n.month_used,
                    total_rx: n.total_rx,
                    total_tx: n.total_tx,
                    fast: n.fast_raw.as_deref(),
                    node: if include_full_node { n.node_raw.as_deref() } else { None },
                });
            }
        }
    }

    let mut removed: Vec<i64> = state
        .nodes
        .keys()
        .copied()
        .filter(|id| !next_map.contains_key(id))
        .collect();
    removed.sort_unstable();
    state.nodes = next_map;

    let inc_changed = state.incidents_hash != snap.inc_hash;
    state.incidents_hash = snap.inc_hash;

    serde_json::to_string(&CachedDeltaMsg {
        kind: "delta",
        admin: snap.admin,
        ts: snap.ts,
        upserts,
        removed,
        incidents: if inc_changed { snap.incidents_raw.as_deref() } else { None },
    })
    .unwrap_or_default()
}

fn build_cached_delta_frame(app: &App, full: bool, state: &mut DeltaState) -> String {
    let snap = ensure_fresh_delta(app, full);
    render_delta_from_snapshot(&snap, state)
}

fn build_scoped_delta_frame(app: &App, meta: &db::SessionMeta, state: &mut DeltaState) -> String {
    let snap = ensure_fresh_scoped_delta(app, meta);
    render_delta_from_snapshot(&snap, state)
}

async fn stream_live_delta(app: Shared, mut socket: WebSocket, session: Option<String>, gzip: bool) {
    let mut rx = subscribe_live(&app);
    let mut state = DeltaState::default();
    let mut prev_key: Option<(u8, String)> = None;
    let mut first = true;
    loop {
        if first {
            first = false;
        } else {
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
                inbound = socket.recv() => match inbound {
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                },
            }
        }
        let Some(audience) = resolve_live_audience(&app, session.as_deref()) else { break };
        let cur_key = match &audience {
            LiveAudience::Public => (0u8, String::new()),
            LiveAudience::Admin => (1u8, String::new()),
            LiveAudience::Scoped(m) => (2u8, format!("{}:{}", m.role, m.allowed_groups)),
        };
        if prev_key.as_ref() != Some(&cur_key) {
            state = DeltaState::default();
            prev_key = Some(cur_key);
        }
        let text = match &audience {
            LiveAudience::Public => build_cached_delta_frame(&app, false, &mut state),
            LiveAudience::Admin => build_cached_delta_frame(&app, true, &mut state),
            LiveAudience::Scoped(meta) => build_scoped_delta_frame(&app, meta, &mut state),
        };
        if text.is_empty() {
            continue;
        }
        let frame = if gzip {
            let mut packed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            let _ = std::io::Write::write_all(&mut packed, text.as_bytes());
            Message::Binary(packed.finish().unwrap_or_default().into())
        } else {
            Message::Text(text.into())
        };
        if !matches!(tokio::time::timeout(SEND_TIMEOUT, socket.send(frame)).await, Ok(Ok(()))) {
            break;
        }
    }
}

// ---- panel write paths ----

/// Names all three causes. `--site` is the one input to this decision that
/// nothing about the request reveals: a hub started with
/// `--site https://198.51.100.7` refuses every provisioning call from an
/// otherwise valid https domain entry, and a tunnelled panel is refused until
/// one is given. `main` warns about the first at startup; this is for whoever
/// reads the panel rather than the journal.
const PROVISIONING_DENIED: &str = "请通过 HTTPS 域名访问面板后添加或安装节点；\
     从隧道或回环地址进面板时，给 hub 加 --site 指定节点可达的域名；\
     --site 必须是 https:// 加域名，不能是 IP、不能带路径";

/// Every browser sends `Origin` with these writes, so its absence points at a
/// proxy clearing it. The panel judges from its own address bar and offers the
/// button, which leaves this as the only account of why the hub refuses.
const ORIGIN_MISSING: &str = "请求没有带 Origin 头。浏览器都会发送它，多半是反向代理清掉了\
     （例如 proxy_set_header Origin \"\"），去掉那一行后再试";

/// Whether this origin is the hub's own machine, which is what a tunnel into the
/// panel leaves in the address bar. Nothing between that browser and the hub is
/// in the clear -- it is the loopback interface, or the tunnel's own encryption
/// -- so the entry is sound; what it lacks is an address a node could use, which
/// is why it counts only alongside `--site`.
fn loopback_origin(origin: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(origin) else { return false };
    let Some(host) = url.host_str() else { return false };
    // host_str keeps the brackets an IPv6 literal is written with.
    let ip = host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>();
    matches!(url.scheme(), "http" | "https")
        && (host == "localhost" || host.ends_with(".localhost") || ip.is_ok_and(|ip| ip.is_loopback()))
}

pub(crate) fn https_domain(site: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(site).ok()?;
    (url.scheme() == "https"
        && url.domain().is_some_and(|d| d != "localhost" && !d.ends_with(".localhost"))
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

/// Whether the browser sending this request is on an https domain entry, which
/// is the only address the panel may build install commands from.
///
/// The browser's own `Origin` answers it. Reconstructing the entry from `Host`
/// and `X-Forwarded-Proto` instead holds only where every proxy in front
/// forwards both, and the common ones do not: the aapanel and BT templates send
/// no `X-Forwarded-Proto`, a bare `proxy_pass` sends its own upstream address as
/// `Host` (as does Apache under `ProxyPreserveHost Off`), `$host` drops a port
/// that is not 443, and a TLS edge ahead of a plaintext hop leaves
/// `X-Forwarded-Proto: http`. Each of those refuses a panel that is in fact on
/// https, and none can be told apart here from a genuine plaintext entry.
/// `Origin` crosses all of them unchanged, and a page cannot forge its own.
///
/// `--site` is measured by the same rule, because it takes this origin's place
/// in the command: an IP or a path there is refused however the panel is
/// reached. It also answers for the one entry this origin cannot: a panel opened
/// over a tunnel reads `http://127.0.0.1:PORT`, which names no address a node
/// could reach, while `--site` names one and the tunnel carries the session
/// under its own encryption.
///
/// The error is the message the panel shows.
fn provisioning_allowed(app: &App, headers: &HeaderMap) -> Result<(), &'static str> {
    if !app.site.is_empty() && https_domain(&app.site).is_none() {
        debug!("provisioning refused: --site {:?} is not an https domain entry", app.site);
        return Err(PROVISIONING_DENIED);
    }
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        debug!("provisioning refused: the request carries no readable Origin");
        return Err(ORIGIN_MISSING);
    };
    if https_domain(origin).is_none() && !(loopback_origin(origin) && !app.site.is_empty()) {
        debug!("provisioning refused: Origin {origin:?} is not an https domain entry");
        return Err(PROVISIONING_DENIED);
    }
    Ok(())
}

/// Range and sign limits every stored node must satisfy, or the reason it does
/// not. Shared because both writers must enforce them: a value one refuses must
/// not be reachable through the other.
fn node_limits(reset_day: Option<u32>, price: Option<f64>, limit: Option<i64>) -> Option<&'static str> {
    if reset_day.is_some_and(|d| !(1..=31).contains(&d)) {
        return Some("流量重置日要在 1 到 31 之间");
    }
    if price.is_some_and(|v| !v.is_finite() || v < 0.0) || limit.is_some_and(|v| v < 0) {
        return Some("价格和流量上限不能是负数");
    }
    None
}

fn base_error(base: Option<u32>) -> Option<&'static str> {
    base.filter(|b| ![1000, 1024].contains(b)).map(|_| "流量计量只能是 1000 或 1024")
}

/// A theme shows the group as a tab label or a section title, so it is held to a
/// length that fits one line on a 390 px phone.
const MAX_GROUP: usize = 13;

/// Trims a group name, or refuses it. Refused rather than truncated: the panel
/// would otherwise report saved a name that is not the one stored.
fn group_error(group: &mut String) -> Option<&'static str> {
    *group = group.trim().to_owned();
    if group.chars().count() > MAX_GROUP || group.chars().any(char::is_control) {
        return Some("分组名最多 13 个字，不能含控制字符");
    }
    None
}

/// Node and probe names, as a panel row, a theme card and a chart legend show
/// them. Refused rather than truncated, as a group name is.
const MAX_NAME: usize = 64;

/// Trims a node name, or refuses it.
fn name_error(name: &mut String) -> Option<&'static str> {
    *name = name.trim().to_owned();
    if name.is_empty() {
        return Some("请填写节点名称");
    }
    if name.chars().count() > MAX_NAME {
        return Some("节点名称最多 64 个字");
    }
    None
}

/// A public remark goes to every visitor in every frame, every two seconds, where
/// a node's public view is about 1 KB; a hundred CJK characters add 300 bytes.
const MAX_PUBLIC_REMARK: usize = 100;

/// Normalizes the currency and billing cycle, or names the one that cannot be
/// stored. The currency is held to the ISO 4217 form of three letters, the only
/// one `Intl.NumberFormat` accepts. Hubs before 1.3.1 stored it unchecked, so a
/// theme still guards the call against a throw. Each cycle length is stored in a
/// single spelling, see `cycle_name`.
fn billing_error(currency: Option<&mut String>, cycle: Option<&mut String>) -> Option<&'static str> {
    if let Some(code) = currency {
        *code = code.trim().to_ascii_uppercase();
        if !(code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase())) {
            return Some("货币要填三个字母的代码，如 USD、CNY、HKD");
        }
    }
    if let Some(cycle) = cycle.filter(|c| *c != "once") {
        let Some(months) = crate::cycle_months(cycle) else {
            return Some("付款周期要是整月，在 1 个月到 100 年之间");
        };
        *cycle = crate::cycle_name(months);
    }
    None
}

fn probe_config_error(watch_targets: Option<&mut String>, probe_extra: Option<i64>) -> Option<&'static str> {
    if probe_extra.is_some_and(|v| !(0..=15).contains(&v)) {
        return Some("扩展探测开关取值只能在 0 到 15 之间");
    }
    if let Some(targets) = watch_targets {
        if targets.len() > 1024 || targets.chars().any(char::is_control) {
            return Some("服务监控目标总长度最多 1024 字节，不能含控制字符");
        }
        let mut cleaned = Vec::new();
        for raw in targets.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if cleaned.len() >= agent_ws::MAX_SERVICES {
                return Some("单个节点最多配置 32 个服务监控目标");
            }
            let valid = if let Some(unit) = raw.strip_prefix("systemd:") {
                !unit.is_empty()
                    && unit.len() <= 64
                    && unit.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@'))
            } else if let Some(proc_name) = raw.strip_prefix("proc:") {
                !proc_name.is_empty()
                    && proc_name.len() <= 64
                    && !proc_name.contains('/')
                    && !proc_name.contains('\\')
            } else if let Some(port_s) = raw.strip_prefix("port:") {
                port_s.parse::<u16>().is_ok_and(|p| p > 0)
            } else if let Some(svc) = raw.strip_prefix("win_svc:") {
                !svc.is_empty()
                    && svc.len() <= 64
                    && svc.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ' '))
            } else {
                false
            };
            if !valid {
                return Some("服务监控目标格式应为 systemd:<单元>、proc:<进程名>、port:<端口> 或 win_svc:<服务名>");
            }
            cleaned.push(raw.to_owned());
        }
        *targets = cleaned.join(",");
    }
    None
}

/// Normalizes a patch, or names the first value that cannot be stored. The one
/// check both the single and the batch write pass through, so the two accept
/// exactly the same values.
pub(crate) fn patch_error(node: &mut NodePatch) -> Option<&'static str> {
    if let Some(message) = node.name.as_mut().and_then(name_error) {
        return Some(message);
    }
    if let Some(group) = &mut node.group {
        if let Some(message) = group_error(group) {
            return Some(message);
        }
    }
    // Refused rather than truncated, as a group name is.
    if let Some(text) = &mut node.public_remark {
        *text = text.trim().to_owned();
        if text.chars().count() > MAX_PUBLIC_REMARK || text.chars().any(char::is_control) {
            return Some("公开备注最多 100 个字，不能含控制字符");
        }
    }
    if node.mute_until.is_some_and(|m| m < 0) {
        return Some("维护截止时间不能是负数");
    }
    node_limits(node.traffic_reset_day, node.price, node.traffic_limit)
        .or_else(|| base_error(node.traffic_base))
        .or_else(|| billing_error(node.currency.as_mut(), node.billing_cycle.as_mut()))
        .or_else(|| reset_error(node.traffic_reset_time, node.billing_timezone.as_mut()))
        .or_else(|| pins(node))
        .or_else(|| probe_config_error(node.watch_targets.as_mut(), node.probe_extra))
}

/// Checks the reset time and the billing zone, trimmed, or names the one that
/// cannot be stored.
fn reset_error(time: Option<u32>, zone: Option<&mut String>) -> Option<&'static str> {
    if time.is_some_and(|t| t >= 86_400) {
        return Some("重置时刻要在 00:00:00 到 23:59:59 之间");
    }
    if let Some(name) = zone {
        *name = name.trim().to_owned();
        if Zone::parse(name).is_none() {
            return Some(zone_refusal("商家时区要填 IANA 时区名，如 Asia/Shanghai；留空跟随 hub"));
        }
    }
    None
}

/// Zone names stored in the settings or on nodes that the host's zoneinfo no
/// longer holds -- tzdata removed, or a zone an update dropped -- each with
/// what stored it: the hub (`None`) or a node's name. Dates then follow the
/// fallback without an error, so startup logs them and the panel marks them.
pub fn unresolved_zones(app: &App) -> Vec<(String, Option<String>)> {
    let mut out: Vec<_> = app
        .db
        .get("timezone")
        .filter(|name| Zone::parse(name).is_none())
        .map(|name| (name, None))
        .into_iter()
        .collect();
    for node in app.db.nodes().unwrap_or_default() {
        if Zone::parse(&node.billing_timezone).is_none() {
            out.push((node.billing_timezone, Some(node.name)));
        }
    }
    out
}

/// Why a zone name was refused: the host when it has no zoneinfo to look any
/// name up in, the name otherwise.
fn zone_refusal(otherwise: &'static str) -> &'static str {
    if Zone::missing_database() {
        "这台机器没有时区数据，先装 tzdata 再设时区"
    } else {
        otherwise
    }
}

/// Normalizes the values set by hand, or names the one that cannot stand. Each
/// takes the place of an automatic value, so it is held to what that value would
/// have to be: the country to the rule a looked-up one passes, as both reach the
/// status page; an address to its own family, stored canonical so the panel's
/// search matches however it was typed.
fn pins(node: &mut NodePatch) -> Option<&'static str> {
    if let Some(cc) = &mut node.country_pin {
        *cc = cc.trim().to_ascii_uppercase();
        if !cc.is_empty() && !(cc.len() == 2 && cc.bytes().all(|b| b.is_ascii_uppercase())) {
            return Some("国家要填两个字母的代码，留空则自动识别");
        }
    }
    for (pin, v6) in [(&mut node.ipv4_pin, false), (&mut node.ipv6_pin, true)] {
        let Some(pin) = pin else { continue };
        let typed = pin.trim();
        let parsed = if v6 {
            typed.parse::<Ipv6Addr>().map(IpAddr::V6)
        } else {
            typed.parse::<Ipv4Addr>().map(IpAddr::V4)
        };
        *pin = match parsed {
            Ok(ip) => ip.to_string(),
            Err(_) if typed.is_empty() => String::new(),
            Err(_) if v6 => return Some("IPv6 要填一个 IPv6 地址，或者留空"),
            Err(_) => return Some("IPv4 要填一个 IPv4 地址，或者留空"),
        };
    }
    None
}

pub async fn me(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    let authed_now = viewer.is_some();
    let (role, username, allowed_groups) = match &viewer {
        Some(ViewerUser(meta)) => (meta.role.clone(), meta.username.clone(), meta.allowed_groups_list()),
        None => (String::new(), String::new(), Vec::new()),
    };
    let github = crate::auth::github_enabled(&app);
    let body = Json(json!({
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
        "site_name": app.db.get("site_name").unwrap_or_else(|| "RustProbe".into()),
        "public_page": app.public_page(),
        "history_days": app.db.retention_days(),
        "site": app.site,
    }));
    if authed_now { body.into_response() } else { cors_public(body) }
}

pub async fn create_node(
    _: Admin,
    State(app): State<Shared>,
    headers: HeaderMap,
    body: Result<Json<Node>, JsonRejection>,
) -> Response {
    if let Err(refusal) = provisioning_allowed(&app, &headers) {
        return answer(StatusCode::FORBIDDEN, refusal);
    }
    let Ok(Json(mut node)) = body else { return bad("节点数据格式不对") };
    if let Some(message) = name_error(&mut node.name)
        .or_else(|| node_limits(Some(node.traffic_reset_day), Some(node.price), Some(node.traffic_limit)))
        .or_else(|| base_error(Some(node.traffic_base)))
        .or_else(|| group_error(&mut node.group))
        .or_else(|| billing_error(Some(&mut node.currency), Some(&mut node.billing_cycle)))
        .or_else(|| reset_error(Some(node.traffic_reset_time), Some(&mut node.billing_timezone)))
        .or_else(|| probe_config_error(Some(&mut node.watch_targets), Some(node.probe_extra)))
    {
        return bad(message);
    }
    let token = random_token();
    match app.db.create_node(&node, &token) {
        // Usable immediately: the install dialog reads the token as it opens, so
        // adding and deploying require no reissue in between.
        Ok(id) => {
            invalidate_snapshot(&app);
            Json(json!({"id": id})).into_response()
        }
        Err(e) => fail(e),
    }
}

// ---- automatic registration ----

/// How long a registration window stays open.
///
/// Provisioning a batch of machines takes minutes, and the window expires on its
/// own rather than depending on someone returning to close it.
const REGISTER_WINDOW: i64 = 3600;

/// How many nodes one window may register.
///
/// Without it, whoever holds the key for the hour could fill the node table. A
/// hundred is well beyond a plausible batch and well short of a problem.
pub(crate) const REGISTER_LIMIT: i64 = 100;

/// The header in which `install.sh` sends the token the machine already holds.
const HELD_TOKEN: &str = "x-node-token";

/// Exchanges a registration key for a node token, so a batch of machines can be
/// installed with one command rather than one panel visit each.
///
/// No session stands behind this route: the caller is `install.sh` on a machine
/// that has never contacted the hub. A key issued by the panel, valid only within
/// [`REGISTER_WINDOW`], serves in place of a session.
///
/// `provisioning_allowed` does not guard it, because a shell script sends no
/// `Origin` and the proxy headers that remain cannot state what address the
/// caller used. Which addresses may be registered against is enforced in
/// `install.sh`, where that address is known: it refuses plaintext to anything
/// but loopback unless `--insecure` is given, the same switch under which the
/// binary it is about to run as root was already fetched in the clear. The
/// window this key belongs to is still opened from an https domain entry alone.
///
/// One request costs at most a lookup on the token's unique index, two setting
/// reads, a `COUNT`, and one transaction inserting the `node` and `traffic` rows
/// plus a `ping_node` row per `auto_join` probe, at most 64. It makes no outbound
/// request, and the router's 64 KiB body limit bounds the name. Requests in flight
/// are not gated: each step is a point read or one small transaction under the
/// database lock, as with the token lookup of the agent handshake, and an address
/// locked out below reaches none of them. 120 concurrent callers with the window
/// closed move the panel's median from 1.1 ms to 2.1-2.8 ms, with or without a
/// held token, on three cores.
pub async fn agent_register(
    State(app): State<Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    // Plain text in, plain text out. The caller is a shell script, as with this
    // route's neighbours: `/install.sh` and `/agent/{arch}` return a script and a
    // binary. A bare token is one `$(curl ...)` away, requiring no JSON parser in
    // a POSIX `sh`.
    name: String,
) -> Response {
    let ip = client_ip(&app, &headers, peer.ip());
    // Counted separately from the sign-in page: a batch install started with a
    // stale key is a misconfigured deploy rather than an attack on the panel, and
    // a shared counter would lock the operator out of their own hub for LOCKOUT.
    if app.registrations.locked(ip) {
        return answer(StatusCode::TOO_MANY_REQUESTS, "too many attempts, try again later");
    }
    // A rerun on a registered machine sends the token it already holds and
    // receives it back while that token still opens a node, so the rerun adds no
    // second node. Ahead of the window and the key: it creates nothing, returns
    // only what the caller already holds -- which the 401 of the agent handshake
    // reveals as well -- and must still succeed once the window has closed. A
    // token whose node was deleted, or which was reissued, falls through.
    if let Some(held) = headers.get(HELD_TOKEN).and_then(|v| v.to_str().ok()).filter(|t| !t.is_empty()) {
        match app.db.node_by_token(held) {
            Ok(Some(_)) => return held.to_owned().into_response(),
            Ok(None) => {}
            // Read as "no node", a failed lookup would register a second node for
            // a machine whose node is intact.
            Err(e) => return script_fail(e),
        }
    }
    // One answer for both "no window is open" and "that key is wrong": the
    // difference is only useful to someone who has neither.
    let closed = || {
        answer(StatusCode::FORBIDDEN, "registration is closed; open a new window from the panel's node list")
    };
    // The name comes from a machine not yet vouched for, and is shown to every
    // visitor until the operator renames the node. Trimmed last: a name made of
    // markup characters and spaces must come out empty, not as a blank, and
    // `create_node` names an empty one after the node's id.
    let name = db::reported_text(&name, MAX_NAME).trim().to_owned();
    // Field defaults live in `Node`'s serde attributes and nowhere else.
    // `Node::default()` is a different set of values -- private, reset day 0 --
    // and a node registered here must match one added through the panel.
    let node = match serde_json::from_value::<Node>(json!({ "name": name })) {
        Ok(node) => node,
        Err(e) => return script_fail(e),
    };
    let token = random_token();
    match app.db.register_node(agent_ws::bearer(&headers).unwrap_or_default(), &node, &token) {
        Ok(db::Registration::Created) => {
            app.registrations.clear(ip);
            invalidate_snapshot(&app);
            token.into_response()
        }
        Ok(db::Registration::Closed) => closed(),
        Ok(db::Registration::WrongKey) => {
            app.registrations.record_failure(ip);
            closed()
        }
        Ok(db::Registration::Full) => answer(
            StatusCode::FORBIDDEN,
            "this window has registered enough nodes; open a new window from the panel's node list",
        ),
        Err(e) => script_fail(e),
    }
}

/// [`fail`] for `install.sh`, whose own output is English and which prints the
/// reply in one line after its own.
fn script_fail(e: impl Into<anyhow::Error>) -> Response {
    warn!("registration failed: {:#}", e.into());
    answer(StatusCode::INTERNAL_SERVER_ERROR, "the hub hit an internal error; its log has the details")
}

/// Opens a registration window with a fresh key. Any previous key stops working
/// the moment this returns.
pub async fn open_register(_: Admin, State(app): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(refusal) = provisioning_allowed(&app, &headers) {
        return answer(StatusCode::FORBIDDEN, refusal);
    }
    let key = random_token();
    let until = Utc::now().timestamp() + REGISTER_WINDOW;
    match app.db.set_registration_window(&key, until) {
        Ok(()) => Json(json!({"register_key": key, "register_left": REGISTER_WINDOW})).into_response(),
        Err(e) => fail(e),
    }
}

/// Seconds the registration window has left, 0 when none is open. What the
/// panel counts down from, rather than the stored deadline: compared with the
/// browser's clock, a deadline is off by as much as that clock is. A browser
/// eight hours fast -- Windows and Linux sharing a machine in UTC+8 -- would hide
/// the command of an open window, and one eight hours slow would show it for
/// eight hours after the key stopped working.
fn register_left(app: &App) -> i64 {
    left_of(register_until(app), Utc::now().timestamp())
}

/// How far past one window a deadline may lie and still count as open. NTP
/// steps rather than slews an offset above a fraction of a second, and such a
/// step back must not shut a window opened under a correct clock.
const REGISTER_SKEW: i64 = 300;

/// Seconds left of a window ending at `until`, read at `now`. The panel's
/// countdown and the gate in `agent_register` both answer from this, so the two
/// cannot disagree. A deadline further ahead than one window plus
/// [`REGISTER_SKEW`] was set under a clock running fast -- an RTC kept in local
/// time, read before NTP corrects it -- and counts as closed: taken at face
/// value, a window opened eight hours fast would admit the key for nine hours
/// once the clock is corrected.
pub(crate) fn left_of(until: i64, now: i64) -> i64 {
    let left = until.saturating_sub(now);
    if left > REGISTER_WINDOW + REGISTER_SKEW {
        0
    } else {
        left.clamp(0, REGISTER_WINDOW)
    }
}

/// The stored deadline, 0 when none was ever set.
fn register_until(app: &App) -> i64 {
    app.db.get("register_until").and_then(|v| v.parse::<i64>().ok()).unwrap_or(0)
}

/// Closes the window early, before the hour elapses.
pub async fn close_register(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.set_registration_window("", 0) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => fail(e),
    }
}

fn is_mute_only_patch(p: &NodePatch) -> bool {
    let NodePatch {
        name,
        public,
        price,
        currency,
        billing_cycle,
        expires_at,
        remark,
        public_remark,
        traffic_limit,
        traffic_base,
        traffic_mode,
        traffic_reset_day,
        traffic_reset_time,
        billing_timezone,
        notify,
        country_pin,
        ipv4_pin,
        ipv6_pin,
        group,
        mute_until,
        watch_targets,
        probe_extra,
    } = p;
    mute_until.is_some()
        && name.is_none()
        && public.is_none()
        && price.is_none()
        && currency.is_none()
        && billing_cycle.is_none()
        && expires_at.is_none()
        && remark.is_none()
        && public_remark.is_none()
        && traffic_limit.is_none()
        && traffic_base.is_none()
        && traffic_mode.is_none()
        && traffic_reset_day.is_none()
        && traffic_reset_time.is_none()
        && billing_timezone.is_none()
        && notify.is_none()
        && country_pin.is_none()
        && ipv4_pin.is_none()
        && ipv6_pin.is_none()
        && group.is_none()
        && watch_targets.is_none()
        && probe_extra.is_none()
}

pub async fn update_node_as(
    user: OperatorUser,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<NodePatch>, JsonRejection>,
) -> Response {
    let Ok(Json(mut node)) = body else { return bad("节点数据格式不对") };
    if user.0.role != "admin" {
        if !is_mute_only_patch(&node) {
            return answer(StatusCode::FORBIDDEN, "运维账号仅允许修改节点维护静默状态");
        }
        match app.db.node(id) {
            Ok(Some(existing)) => {
                if !user.0.allows_group(&existing.group) {
                    return answer(StatusCode::FORBIDDEN, "无权操作未授权分组的节点");
                }
            }
            Ok(None) => return no_such_node(),
            Err(e) => return fail(e),
        }
    }
    if let Some(message) = patch_error(&mut node) {
        return bad(message);
    }
    let push_cfg = node.watch_targets.is_some() || node.probe_extra.is_some();
    match app.db.update_node(id, &node) {
        Ok(true) => {
            if push_cfg {
                agent_ws::push_node_config(&app, &[id]);
            }
            invalidate_snapshot(&app);
            Json(json!({"ok": true})).into_response()
        }
        Ok(false) => no_such_node(),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
pub async fn update_node(
    _: Admin,
    state: State<Shared>,
    path: Path<i64>,
    body: Result<Json<NodePatch>, JsonRejection>,
) -> Response {
    update_node_as(OperatorUser::admin(), state, path, body).await
}

/// What a batch may set: the settings the panel applies across a selection.
/// An allowlist, so a field added to [`NodePatch`] later, possibly one that
/// describes a single machine, is refused here until it is listed.
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct BatchPatch {
    group: Option<String>,
    notify: Option<bool>,
}

#[derive(Deserialize)]
pub struct NodeBatch {
    ids: Vec<i64>,
    #[serde(default)]
    patch: BatchPatch,
}

/// Applies one patch to every selected node, all or none.
pub async fn update_nodes(
    _: Admin,
    State(app): State<Shared>,
    body: Result<Json<NodeBatch>, JsonRejection>,
) -> Response {
    let Ok(Json(NodeBatch { mut ids, patch })) = body else {
        return bad("批量修改只支持分组和通知");
    };
    ids.sort_unstable();
    ids.dedup();
    if ids.is_empty() {
        return bad("没有选中节点");
    }
    let mut patch = NodePatch { group: patch.group, notify: patch.notify, ..Default::default() };
    if let Some(message) = patch_error(&mut patch) {
        return bad(message);
    }
    match app.db.update_nodes(&ids, &patch) {
        Ok(true) => {
            invalidate_snapshot(&app);
            Json(json!({"updated": ids.len()})).into_response()
        }
        Ok(false) => answer(StatusCode::NOT_FOUND, "有节点已被删除，没有做任何修改；刷新后重新选择"),
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
pub struct BatchActionRequest {
    ids: Vec<i64>,
    action: String,
    #[serde(default)]
    public: Option<bool>,
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    notify: Option<bool>,
    #[serde(default)]
    billing_cycle: Option<String>,
    #[serde(default)]
    currency: Option<String>,
    #[serde(default)]
    price: Option<f64>,
    #[serde(default)]
    traffic_limit: Option<i64>,
    #[serde(default)]
    traffic_mode: Option<String>,
    #[serde(default)]
    traffic_reset_day: Option<u32>,
    #[serde(default)]
    traffic_base: Option<u32>,
    #[serde(default)]
    mute_until: Option<i64>,
    #[serde(default)]
    watch_targets: Option<String>,
    #[serde(default)]
    probe_extra: Option<i64>,
    #[serde(default)]
    task_ids: Vec<i64>,
}

/// `POST /api/nodes/batch`: action-based batch management (`delete`,
/// `set_public`, `set_group`, `set_notify`, `set_billing`, `set_mute`).
pub async fn batch_nodes_as(
    user: OperatorUser,
    State(app): State<Shared>,
    body: Result<Json<BatchActionRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(mut req)) = body else {
        return bad("批量操作请求格式不对");
    };
    req.ids.sort_unstable();
    req.ids.dedup();
    if req.ids.is_empty() {
        return bad("没有选中节点");
    }
    if user.0.role != "admin" {
        if req.action != "set_mute" {
            return answer(StatusCode::FORBIDDEN, "运维账号仅允许批量修改维护静默状态");
        }
        let all_nodes = match app.db.nodes() {
            Ok(n) => n,
            Err(e) => return fail(e),
        };
        let group_by_id: std::collections::HashMap<i64, String> =
            all_nodes.into_iter().map(|n| (n.id, n.group)).collect();
        for id in &req.ids {
            let Some(group) = group_by_id.get(id) else {
                return answer(StatusCode::NOT_FOUND, "有节点已被删除，没有做任何修改；刷新后重新选择");
            };
            if !user.0.allows_group(group) {
                return answer(StatusCode::FORBIDDEN, "包含未授权分组的节点，拒绝批量操作");
            }
        }
    }
    if req.action == "delete" {
        let ids = req.ids;
        let ids_for_db = ids.clone();
        let hub = app.clone();
        let deleted = tokio::task::spawn_blocking(move || hub.db.delete_nodes(&ids_for_db)).await;
        match deleted.map_err(anyhow::Error::from).and_then(|r| r) {
            Ok(affected) => {
                {
                    let mut agents = app.agents.write().unwrap_or_else(|e| e.into_inner());
                    for id in &ids {
                        agents.remove(id);
                    }
                }
                {
                    let mut readings = crate::db::lock(&app.readings);
                    for id in &ids {
                        readings.remove(id);
                        agent_ws::forget_locate(*id);
                    }
                }
                invalidate_snapshot(&app);
                return Json(json!({"ok": true, "affected": affected})).into_response();
            }
            Err(e) => return fail(e),
        }
    }

    if req.action == "bind_ping_tasks" || req.action == "unbind_ping_tasks" {
        let bind = req.action == "bind_ping_tasks";
        if req.ids.len() > 256 {
            return bad("单次批量绑定最多选择 256 台节点");
        }
        let mut task_ids = req.task_ids;
        task_ids.sort_unstable();
        task_ids.dedup();
        if task_ids.is_empty() || task_ids.len() > 256 {
            return bad("请选择 1 到 256 个探测任务");
        }
        let ids_for_db = req.ids.clone();
        let hub = app.clone();
        let res = tokio::task::spawn_blocking(move || {
            hub.db.batch_bind_ping_tasks(&ids_for_db, &task_ids, bind)
        })
        .await;
        return match res.map_err(anyhow::Error::from).and_then(|r| r) {
            Ok(affected) => {
                agent_ws::push_ping_tasks(&app, None);
                invalidate_snapshot(&app);
                Json(json!({"ok": true, "affected": affected})).into_response()
            }
            Err(e) => fail(e),
        };
    }

    if req.action == "reprobe" {
        if req.ids.len() > 64 {
            return bad("单次最多同时重测 64 台节点");
        }
        let hub_check = app.clone();
        let req_ids = req.ids.clone();
        let existing_ids: Vec<i64> = match tokio::task::spawn_blocking(move || {
            let all = hub_check.db.nodes()?;
            let present: std::collections::HashSet<i64> = all.into_iter().map(|n| n.id).collect();
            anyhow::Ok(req_ids.into_iter().filter(|id| present.contains(id)).collect::<Vec<_>>())
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
        {
            Ok(v) if !v.is_empty() => v,
            Ok(_) => return answer(StatusCode::NOT_FOUND, "选中的节点不存在或已被删除"),
            Err(e) => return fail(e),
        };
        let agent_notified = agent_ws::push_reprobe(&app, &existing_ids);
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
        let mut tasks = Vec::with_capacity(existing_ids.len());
        for id in existing_ids.iter().copied() {
            let hub = app.clone();
            let gate = std::sync::Arc::clone(&sem);
            tasks.push(tokio::spawn(async move {
                let _permit = gate.acquire_owned().await.ok();
                agent_ws::refresh_node_rir_country(&hub, id).await.is_some()
            }));
        }
        let mut rir_updated = 0usize;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(30), async {
            for h in tasks {
                if matches!(h.await, Ok(true)) {
                    rir_updated += 1;
                }
            }
        })
        .await;
        invalidate_snapshot(&app);
        return Json(json!({
            "ok": true,
            "affected": existing_ids.len(),
            "rir_updated": rir_updated,
            "agent_notified": agent_notified,
        }))
        .into_response();
    }

    let mut patch = match req.action.as_str() {
        "set_public" => {
            let Some(public) = req.public else {
                return bad("请指定公开状态");
            };
            NodePatch { public: Some(public), ..Default::default() }
        }
        "set_group" => NodePatch { group: Some(req.group.unwrap_or_default()), ..Default::default() },
        "set_notify" => {
            let Some(notify) = req.notify else {
                return bad("请指定通知开关");
            };
            NodePatch { notify: Some(notify), ..Default::default() }
        }
        "set_billing" => {
            if req.billing_cycle.is_none()
                && req.currency.is_none()
                && req.price.is_none()
                && req.traffic_limit.is_none()
                && req.traffic_mode.is_none()
                && req.traffic_reset_day.is_none()
                && req.traffic_base.is_none()
            {
                return bad("请指定要修改的计费或流量字段");
            }
            NodePatch {
                billing_cycle: req.billing_cycle,
                currency: req.currency,
                price: req.price,
                traffic_limit: req.traffic_limit,
                traffic_mode: req.traffic_mode,
                traffic_reset_day: req.traffic_reset_day,
                traffic_base: req.traffic_base,
                ..Default::default()
            }
        }
        "set_mute" => {
            let Some(mute_until) = req.mute_until else {
                return bad("请指定维护截止时间");
            };
            NodePatch { mute_until: Some(mute_until), ..Default::default() }
        }
        "set_probe_config" | "set_probe" => {
            if req.watch_targets.is_none() && req.probe_extra.is_none() {
                return bad("请指定服务监控目标或扩展探测开关");
            }
            NodePatch {
                watch_targets: req.watch_targets,
                probe_extra: req.probe_extra,
                ..Default::default()
            }
        }
        _ => return bad("不支持的批量操作"),
    };

    if let Some(message) = patch_error(&mut patch) {
        return bad(message);
    }
    let push_cfg = patch.watch_targets.is_some() || patch.probe_extra.is_some();
    match app.db.update_nodes(&req.ids, &patch) {
        Ok(true) => {
            if push_cfg {
                agent_ws::push_node_config(&app, &req.ids);
            }
            invalidate_snapshot(&app);
            Json(json!({"ok": true, "affected": req.ids.len()})).into_response()
        }
        Ok(false) => answer(StatusCode::NOT_FOUND, "有节点已被删除，没有做任何修改；刷新后重新选择"),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
pub async fn batch_nodes(
    _: Admin,
    state: State<Shared>,
    body: Result<Json<BatchActionRequest>, JsonRejection>,
) -> Response {
    batch_nodes_as(OperatorUser::admin(), state, body).await
}

#[derive(Deserialize)]
pub struct Order {
    ids: Vec<i64>,
}

/// The list must name every node exactly once, checked inside the transaction
/// that renumbers rather than here: re-reading the node list first would only
/// race the write it guards.
pub async fn reorder_nodes(_: Admin, State(app): State<Shared>, Json(order): Json<Order>) -> Response {
    match app.db.reorder_nodes(&order.ids) {
        Ok(()) => {
            invalidate_snapshot(&app);
            Json(json!({"ok": true})).into_response()
        }
        Err(e) => fail(e),
    }
}

pub async fn delete_node(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match app.db.delete_node(id) {
        Ok(true) => {}
        Ok(false) => return no_such_node(),
        Err(e) => return fail(e),
    }
    // The token is checked at the handshake, so deleting the row does not end a
    // connection already open on it; dropping the sender does. Dropped after the
    // delete, so the reconnect that follows finds no token to accept, and a
    // handshake in flight, which `agent_ws::enlist` checks again once its entry
    // is in place, either finds none or has its entry removed here. The same
    // order holds in `reset_token` below.
    app.agents.write().unwrap_or_else(|e| e.into_inner()).remove(&id);
    // Its held reading as well, which no node would book.
    crate::db::lock(&app.readings).remove(&id);
    agent_ws::forget_locate(id);
    invalidate_snapshot(&app);
    Json(json!({"ok": true})).into_response()
}

/// Issues a fresh token, invalidating the old one immediately.
///
/// Always an explicit action: rotate a token believed to have leaked, then
/// reinstall the agent. Reading the install command does not pass through here.
pub async fn reset_token(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    let token = random_token();
    match app.db.reset_token(id, &token) {
        Ok(true) => {}
        Ok(false) => return no_such_node(),
        Err(e) => return fail(e),
    }
    // The token is checked at the handshake, so a session opened with the old
    // one would continue reporting. Dropping the sender ends that loop; the
    // agent reconnects and is refused. Its own teardown leaves the entry
    // untouched, because the session tag no longer matches.
    app.agents.write().unwrap_or_else(|e| e.into_inner()).remove(&id);
    // The node shows offline at once rather than when the frame expires.
    invalidate_snapshot(&app);
    // The token alone: the panel builds the command, and one place needs to know
    // its form.
    Json(json!({"token": token})).into_response()
}

/// A node's token, for the install command the panel shows. Not part of the
/// node list, where it would share an answer with strings agents report: a
/// proxy compressing that answer would let one rogue agent guess it a character
/// at a time from the compressed length.
pub async fn node_token(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match app.db.node(id) {
        Ok(Some(node)) => {
            ([(header::CACHE_CONTROL, "no-store")], Json(json!({"token": node.token}))).into_response()
        }
        Ok(None) => no_such_node(),
        Err(e) => fail(e),
    }
}

pub async fn patch_traffic(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    Json(p): Json<TrafficPatch>,
) -> Response {
    if [p.total_rx, p.total_tx, p.month_rx, p.month_tx].into_iter().flatten().any(|v| v < 0) {
        return bad("流量不能是负数");
    }
    match app.db.set_traffic(id, &p) {
        Ok(true) => {
            invalidate_snapshot(&app);
            Json(json!({"ok": true})).into_response()
        }
        Ok(false) => no_such_node(),
        Err(e) => fail(e),
    }
}

pub async fn ping_tasks_view(user: ViewerUser, State(app): State<Shared>) -> Response {
    let mut tasks = match app.db.ping_tasks() {
        Ok(tasks) => tasks,
        Err(e) => return fail(e),
    };
    if user.0.role != "admin" {
        let nodes = match app.db.nodes() {
            Ok(nodes) => nodes,
            Err(e) => return fail(e),
        };
        let ids: std::collections::HashSet<_> = nodes.iter()
            .filter(|node| user.0.allows_group(&node.group))
            .map(|node| node.id)
            .collect();
        tasks.retain_mut(|task| {
            let total = task.nodes.len();
            task.nodes.retain(|id| ids.contains(id));
            if task.nodes.len() != total {
                // These fields hold the latest report across all assignments.
                task.last_status = None;
                task.last_cert_days = None;
                task.last_jitter = None;
            }
            !task.nodes.is_empty()
        });
    }
    Json(json!({"tasks": tasks})).into_response()
}

#[cfg(test)]
#[allow(dead_code)]
pub async fn ping_tasks(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.ping_tasks() {
        Ok(tasks) => Json(json!({"tasks": tasks})).into_response(),
        Err(e) => fail(e),
    }
}

/// As `reorder_nodes`. Nothing is pushed to the agents: the list they run is in
/// id order, see `ping_tasks_for`.
pub async fn reorder_ping_tasks(_: Admin, State(app): State<Shared>, Json(order): Json<Order>) -> Response {
    match app.db.reorder_ping_tasks(&order.ids) {
        Ok(()) => Json(json!({"ok": true})).into_response(),
        Err(e) => fail(e),
    }
}

/// A probe target the agent can resolve: `host:port`, with an IPv6 literal
/// bracketed as a URL writes one.
///
/// A bare `contains(':')` admitted three forms that never connect: a bare IPv6
/// address, which is all colons; `:443` with no host; and `host:` with no port.
/// The agent's `lookup_host` errors on each, `tcp_ping` returns -1, and the chart
/// draws a probe at 100% loss indefinitely with nothing in any log identifying
/// the target as the cause.
fn valid_target(target: &str) -> bool {
    let (host, port) = match target.strip_prefix('[') {
        Some(rest) => match rest.split_once("]:") {
            Some(pair) => pair,
            None => return false,
        },
        // Unbracketed, so the last colon is the port separator; anything still
        // containing a colon is an IPv6 address that required brackets.
        None => match target.rsplit_once(':') {
            Some((host, port)) if !host.contains(':') => (host, port),
            _ => return false,
        },
    };
    !host.is_empty() && port.parse::<u16>().is_ok_and(|p| p > 0)
}

/// The longest probe target, in bytes: a 253-character host name with its
/// trailing dot, then `:65535`. Every target assigned to a node travels to it
/// in one `ping.tasks` frame, which the agent refuses past 64 KiB, the same
/// ceiling as [`MAX_FRAME`]; refused, the agent drops the session and receives
/// the same frame on every reconnect, and the node stays offline. Control
/// characters are refused, so a target grows at most twofold in JSON (`"` and
/// `\` escaped), which with each task's other fields keeps a full list near
/// 37 KB.
const MAX_TARGET: usize = 260;
const _: () = assert!(Db::MAX_PROBES_PER_NODE as usize * (2 * MAX_TARGET + 64) <= MAX_FRAME);

fn valid_http_target(target: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(target) else { return false };
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|h| !h.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
}

fn normalize_icmp_target(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let host = if let Some(rest) = raw.strip_prefix('[') {
        if let Some((v6, port)) = rest.split_once("]:") {
            if !port.parse::<u16>().is_ok_and(|p| p > 0) {
                return None;
            }
            v6
        } else {
            rest.strip_suffix(']')?
        }
    } else if let Some((h, port)) = raw.rsplit_once(':') {
        if !h.contains(':') {
            if !port.parse::<u16>().is_ok_and(|p| p > 0) {
                return None;
            }
            h
        } else {
            raw
        }
    } else {
        raw
    };

    if let Ok(ip) = host.parse::<IpAddr>() {
        let canon = ip.to_canonical();
        return agent_ws::public(canon).then(|| canon.to_string());
    }

    let domain = host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase();
    if domain.is_empty()
        || domain.len() > 253
        || !domain.contains('.')
        || domain == "localhost"
        || domain.ends_with(".localhost")
        || domain.ends_with(".local")
        || domain.ends_with(".internal")
    {
        return None;
    }
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.iter().any(|l| {
        l.is_empty()
            || l.len() > 63
            || l.starts_with('-')
            || l.ends_with('-')
            || !l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        return None;
    }
    if labels.last().is_some_and(|tld| tld.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    Some(domain)
}

pub(crate) fn valid_probe_target(kind: &str, target: &str) -> bool {
    if target.is_empty() || target.len() > MAX_TARGET || target.chars().any(char::is_control) {
        return false;
    }
    match kind {
        "http" => valid_http_target(target),
        "icmp" => normalize_icmp_target(target).is_some(),
        "tcp" => valid_target(target),
        _ => false,
    }
}

pub async fn save_ping_task(_: Admin, State(app): State<Shared>, Json(mut task): Json<PingTask>) -> Response {
    task.name = task.name.trim().to_owned();
    task.target = task.target.trim().to_owned();
    task.chain = task.chain.trim().to_owned();
    task.kind = task.kind.trim().to_ascii_lowercase();
    if task.kind.is_empty() {
        task.kind = "tcp".into();
    }
    if !matches!(task.kind.as_str(), "tcp" | "http" | "icmp") {
        return bad("探测类型只能是 tcp、http 或 icmp");
    }
    if task.name.is_empty() || task.target.is_empty() {
        return bad("请填写名称和目标");
    }
    if task.name.chars().count() > MAX_NAME {
        return bad("名称最多 64 个字");
    }
    if task.chain.chars().count() > 200 || task.chain.chars().any(char::is_control) {
        return bad("链路说明最多 200 个字，不能含控制字符");
    }
    if task.target.len() > MAX_TARGET {
        return bad(&format!("目标太长，最多 {MAX_TARGET} 字节（一个汉字占 3 字节）"));
    }
    if task.target.chars().any(char::is_control) {
        return bad("目标里有不可见的字符，删掉重新输入");
    }
    match task.kind.as_str() {
        "http" => {
            if !valid_http_target(&task.target) {
                return bad("HTTP 探测目标要写成完整的 http:// 或 https:// 地址");
            }
            if task.expect_code != 0 && !(100..=599).contains(&task.expect_code) {
                return bad("期望状态码要填 0（默认 2xx/3xx）或 100 到 599 之间的整数");
            }
            if task.expect_keyword.chars().count() > 128 || task.expect_keyword.chars().any(char::is_control) {
                return bad("响应关键字最多 128 个字，不能含控制字符");
            }
        }
        "icmp" => {
            let Some(clean_host) = normalize_icmp_target(&task.target) else {
                return bad("ICMP 探测目标必须是合法的公网 IP 或域名（若带端口会自动剥离）");
            };
            task.target = clean_host;
            task.expect_code = 0;
            task.expect_keyword.clear();
        }
        _ => {
            if !valid_target(&task.target) {
                return bad("目标要写成「主机:端口」，例如 1.1.1.1:443 或 [2606:4700:4700::1111]:443");
            }
            task.expect_code = 0;
            task.expect_keyword.clear();
        }
    }
    if !(Db::MIN_PROBE_INTERVAL..=3_600).contains(&task.interval) {
        return bad(&format!("间隔要在 {} 到 3600 秒之间", Db::MIN_PROBE_INTERVAL));
    }
    match app.db.save_ping_task(&task) {
        Ok(id) => {
            agent_ws::push_ping_tasks(&app, None);
            Json(json!({"id": id})).into_response()
        }
        Err(e) => fail(e),
    }
}

pub async fn update_ping_task(
    admin: Admin,
    state: State<Shared>,
    Path(id): Path<i64>,
    Json(mut task): Json<PingTask>,
) -> Response {
    task.id = id;
    save_ping_task(admin, state, Json(task)).await
}

/// The probes ticked for one node, and `base`, those it had when the editor
/// opened; see `Db::set_node_ping_tasks`.
#[derive(Deserialize)]
pub struct NodeProbes {
    tasks: Vec<i64>,
    base: Vec<i64>,
}

pub async fn reprobe_node(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match app.db.node(id) {
        Ok(Some(_)) => {}
        Ok(None) => return no_such_node(),
        Err(e) => return fail(e),
    }
    let agent_notified = agent_ws::push_reprobe(&app, &[id]) > 0;
    let ip_rir_country = agent_ws::refresh_node_rir_country(&app, id).await;
    invalidate_snapshot(&app);
    Json(json!({
        "ok": true,
        "ip_rir_country": ip_rir_country.unwrap_or_default(),
        "agent_notified": agent_notified,
    }))
    .into_response()
}

pub async fn set_node_ping_tasks(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<NodeProbes>, JsonRejection>,
) -> Response {
    let Ok(Json(probes)) = body else { return bad("监控列表格式不对") };
    match app.db.set_node_ping_tasks(id, &probes.tasks, &probes.base) {
        Ok(true) => {
            agent_ws::push_ping_tasks(&app, Some(id));
            Json(json!({"ok": true})).into_response()
        }
        Ok(false) => no_such_node(),
        Err(e) => fail(e),
    }
}

pub async fn delete_ping_task(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    let hub = app.clone();
    let deleted = tokio::task::spawn_blocking(move || hub.db.delete_ping_task(id)).await;
    match deleted.map_err(anyhow::Error::from).and_then(|r| r) {
        Ok(()) => {
            agent_ws::push_ping_tasks(&app, None);
            Json(json!({"ok": true})).into_response()
        }
        Err(e) => fail(e),
    }
}

/// Settings the panel may read. Secrets are deliberately excluded: the client can
/// set the GitHub secret but never read it back.
const READABLE_SETTINGS: &[&str] = &[
    "site_name",
    "site_url",
    "ops_pubkey",
    "public_page",
    "github_client_id",
    "github_allowed_users",
    "oidc_name",
    "oidc_issuer",
    "oidc_auth_url",
    "oidc_token_url",
    "oidc_userinfo_url",
    "oidc_client_id",
    "oidc_admin_subjects",
    "retention_days",
    "theme",
    "github_proxy",
    "update_notice",
    "favicon",
    "touch_icon",
    "origin_cdn_only",
    "timezone",
    "tsdb_compact",
    "rbl_enable",
    "backup_schedule",
    "backup_hour",
    "backup_target",
    "backup_s3_endpoint",
    "backup_s3_region",
    "backup_s3_bucket",
    "backup_s3_access_key",
    "backup_s3_prefix",
    "backup_webdav_url",
    "backup_webdav_user",
    "backup_telegram_chat_id",
];

// ---- the database itself ----

/// The largest single request the two upload routes accept, and the reason they
/// sit outside the router's 64 KiB body limit. It is twice the 4 MiB the panel
/// sends, so the chunk size remains the panel's concern alone and requires no
/// negotiated handshake.
///
/// **This, not the two ceilings below, is what a reverse proxy must pass.** A
/// backup of any size arrives 4 MiB at a time, so `client_max_body_size` no
/// longer tracks the size of the database.
pub const MAX_CHUNK: usize = 8 * 1024 * 1024;

/// Whole-file ceilings, one per route, checked against the declared `total` on
/// the first request rather than by counting bytes as they arrive, so an
/// oversized upload is refused before a byte is sent.
///
/// The backup ceiling bounds how long a restore holds the connection every read
/// and write passes through, while the panel and the public page wait and the
/// agents' reports queue: a 1.5 GiB copy measured 20.5 s from the page cache, so
/// 1 GiB is 14 s, or 27 s at the ~40 MB/s measured from disk -- within the 90 s
/// an agent waits before reconnecting. It clears what history can reach: at 300
/// nodes with four probes, a week of minute rows and a year of hourly ones come
/// to about 720 MiB.
pub const MAX_RESTORE: u64 = 1024 * 1024 * 1024;
pub const MAX_THEME: u64 = 32 * 1024 * 1024;

/// One request of an upload: `total` is the whole file, `offset` where this piece
/// belongs within it.
///
/// There is no upload id, session or server-side bookkeeping: the state of an
/// upload is the length of the file on disk. A piece continues an upload only if
/// it begins exactly where the last ended, `offset = 0` truncates whatever an
/// interrupted attempt left behind, and nothing is ever left to collect.
#[derive(Deserialize)]
pub struct Chunk {
    offset: u64,
    total: u64,
}

/// Appends one piece to `path`, returning the file's length afterwards; the
/// caller compares that against `total` to determine completion.
///
/// A piece lands whole or not at all -- a failure truncates back to where it
/// began -- so retrying one always aligns on the same offset.
///
/// ponytail: strictly sequential, one round trip per chunk. Concurrent pieces
/// would require pwrite, a commit step and a hash to prove there are no gaps,
/// and would save about a second on a 6.7 MB backup.
async fn receive(path: &str, chunk: &Chunk, max: u64, body: axum::body::Body) -> Result<u64, anyhow::Error> {
    if chunk.total == 0 || chunk.total > max {
        refuse!("文件必须在 1 字节到 {} MiB 之间", max / 1024 / 1024);
    }
    if chunk.offset > chunk.total {
        refuse!("分片位置越过了文件末尾");
    }

    let mut options = std::fs::OpenOptions::new();
    // Only the first piece may create the file, and it truncates: whatever an
    // interrupted upload left behind is overwritten rather than accumulated.
    if chunk.offset == 0 {
        options.write(true).create(true).truncate(true);
    } else {
        options.append(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            refuse!("这次上传已经不在了，请从头开始")
        }
        Err(e) => return Err(e.into()),
    };

    let already = file.metadata()?.len();
    if already != chunk.offset {
        refuse!("分片接不上：已经收到 {already} 字节，这一片却从 {} 开始", chunk.offset);
    }

    match append(&mut file, chunk, body).await {
        Ok(received) => Ok(chunk.offset + received),
        Err(e) => {
            // Undo a partially written piece so a retry aligns again.
            let _ = file.set_len(chunk.offset);
            Err(e)
        }
    }
}

/// Streams one request body onto the end of `file`. The byte count is checked
/// here as well as by the route's body limit: these are the only paths on the hub
/// that write a caller's bytes to disk, so they do not depend on a layer that
/// could be reordered away.
async fn append(
    file: &mut std::fs::File,
    chunk: &Chunk,
    body: axum::body::Body,
) -> Result<u64, anyhow::Error> {
    use anyhow::Context;
    use std::io::Write;
    use std::pin::Pin;

    let mut stream = body.into_data_stream();
    let mut received = 0u64;
    while let Some(piece) =
        std::future::poll_fn(|cx| futures_core::Stream::poll_next(Pin::new(&mut stream), cx)).await
    {
        // The client went away mid-piece, as a cancelled upload does.
        let piece = piece.context(crate::Shown("上传中断了，请重新上传".into()))?;
        received += piece.len() as u64;
        if chunk.offset + received > chunk.total {
            refuse!("这一片超出了声明的文件大小");
        }
        file.write_all(&piece)?;
    }
    Ok(received)
}

/// A scratch file beside the database, so the copy lands on the same filesystem
/// the database has room on. The random component keeps two concurrent calls
/// apart, since `VACUUM INTO` refuses a file that is not empty.
fn scratch_path(app: &App, kind: &str) -> String {
    format!("{}.{kind}-{}.tmp", app.db.file(), &random_token()[..16])
}

/// The data page's figures.
///
/// Off the runtime, like the three routes below: `stats` counts every row of
/// both tiers of history -- all WITHOUT ROWID, so each count is a full index
/// scan -- 127 ms at 2.2M rows with the file cached, growing with
/// `retention_days`, and uncached, as long as reading the file takes.
pub async fn db_stats(_: Admin, State(app): State<Shared>) -> Response {
    match tokio::task::spawn_blocking(move || app.db.stats()).await {
        Ok(Ok(stats)) => Json(stats).into_response(),
        Ok(Err(e)) => fail(e),
        Err(e) => fail(anyhow::anyhow!(e)),
    }
}

/// Returns a compact copy of the whole database.
///
/// The copy is written beside the live file and then unlinked while still open,
/// so it exists only for the duration of this response: a client that
/// disconnects partway through leaves nothing behind, and nothing on disk
/// outlives the download.
pub async fn db_backup(_: Admin, State(app): State<Shared>) -> Response {
    let path = scratch_path(&app, "backup");
    let stamp = app.db.hub_zone().local(Utc::now()).format("%Y%m%d-%H%M%S");
    // Off the runtime: this reads the entire database, through a connection of
    // its own, so the agents' writes continue meanwhile. Opened and unlinked on
    // the same thread: a client that disconnects during the copy drops this
    // handler, and the blocking task still removes the file.
    let copied = tokio::task::spawn_blocking(move || {
        let opened = app.db.backup_into(&path).and_then(|()| Ok(std::fs::File::open(&path)?));
        let _ = std::fs::remove_file(&path);
        let file = opened?;
        let size = file.metadata()?.len();
        Ok::<_, anyhow::Error>((file, size))
    })
    .await;
    match copied.map_err(anyhow::Error::from).and_then(|r| r) {
        Ok((file, size)) => (
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
                (header::CONTENT_LENGTH, size.to_string()),
                // The entire credential store: no shared cache may retain a copy.
                (header::CACHE_CONTROL, "no-store".to_owned()),
                (header::CONTENT_DISPOSITION, format!("attachment; filename=\"monitor-{stamp}.db\"")),
            ],
            axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(tokio::fs::File::from_std(file))),
        )
            .into_response(),
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
pub struct ChunkRequest {
    upload_id: String,
    #[serde(flatten)]
    chunk: Chunk,
}

struct UploadSlot {
    id: String,
    session: String,
    total: u64,
    updated: std::time::Instant,
}

static RESTORE_UPLOAD: tokio::sync::Mutex<Option<UploadSlot>> = tokio::sync::Mutex::const_new(None);
static RESTORE_APPLY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
static THEME_UPLOAD: tokio::sync::Mutex<Option<UploadSlot>> = tokio::sync::Mutex::const_new(None);
static THEME_APPLY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

struct UploadTarget {
    slot: &'static tokio::sync::Mutex<Option<UploadSlot>>,
    limit: u64,
    incoming: String,
    staged: String,
}

enum UploadedChunk {
    Pending(u64),
    Ready(String),
}

async fn accept_chunk(
    app: &App,
    headers: &HeaderMap,
    query: ChunkRequest,
    body: axum::body::Body,
    target: UploadTarget,
) -> Result<UploadedChunk, Response> {
    let Some(session) = current_session(headers) else {
        return Err(answer(StatusCode::UNAUTHORIZED, "请重新登录"));
    };
    let chunk = &query.chunk;
    if chunk.total == 0 || chunk.total > target.limit || chunk.offset >= chunk.total {
        return Err(bad("分片位置或文件大小无效"));
    }
    let id = &query.upload_id;
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad("无效的上传标识"));
    }
    let mut state = target.slot.lock().await;
    let path = &target.incoming;
    if state.as_ref().is_some_and(|old| old.updated.elapsed() > std::time::Duration::from_secs(300)) {
        let _ = std::fs::remove_file(path);
        *state = None;
    }
    if chunk.offset == 0 && state.as_ref().is_none_or(|old| old.session == session) {
        *state = Some(UploadSlot {
            id: id.clone(), session: session.clone(), total: chunk.total, updated: std::time::Instant::now(),
        });
    }
    let Some(active) = state.as_mut().filter(|old| old.id == *id && old.session == session && old.total == chunk.total) else {
        return Err(answer(StatusCode::CONFLICT, "分片不属于当前上传会话，请重新开始"));
    };
    active.updated = std::time::Instant::now();
    let received = match tokio::time::timeout(std::time::Duration::from_secs(60), receive(path, chunk, target.limit, body)).await {
        Ok(Ok(received)) => received,
        Ok(Err(error)) => return Err(fail(error)),
        Err(_) => {
            let _ = std::fs::remove_file(path);
            *state = None;
            return Err(answer(StatusCode::REQUEST_TIMEOUT, "分片上传超时，请重新开始"));
        }
    };
    if received < chunk.total {
        return Ok(UploadedChunk::Pending(received));
    }

    if !app.db.session_meta(&session).is_some_and(|meta| meta.role == "admin") {
        let _ = std::fs::remove_file(path);
        *state = None;
        return Err(answer(StatusCode::UNAUTHORIZED, "应用前会话已失效"));
    }
    *state = None;
    if let Err(error) = std::fs::rename(path, &target.staged) {
        let _ = std::fs::remove_file(path);
        return Err(fail(error));
    }
    Ok(UploadedChunk::Ready(target.staged))
}

/// A restore is bound to an upload id and its originating admin session.
pub async fn db_restore(
    _: Admin,
    State(app): State<Shared>,
    Query(query): Query<ChunkRequest>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let Ok(permit) = RESTORE_APPLY.try_acquire() else {
        return answer(StatusCode::CONFLICT, "另一项恢复正在应用");
    };
    let target = UploadTarget {
        slot: &RESTORE_UPLOAD,
        limit: MAX_RESTORE,
        incoming: format!("{}.upload", app.db.file()),
        staged: scratch_path(&app, "restoring"),
    };
    let source = match accept_chunk(&app, &headers, query, body, target).await {
        Ok(UploadedChunk::Ready(source)) => source,
        Ok(UploadedChunk::Pending(received)) => return Json(json!({"received": received})).into_response(),
        Err(response) => return response,
    };
    match restore(&app, &source, permit).await {
        Ok(()) => Json(json!({"ok": true, "sign_in_required": true})).into_response(),
        Err(error) => fail(error),
    }
}

/// Everything after the upload, on one blocking thread. hyper drops the handler
/// when the client disconnects, as a proxy's read timeout does on a large
/// restore, and shutdown drops it after `DRAIN`; a blocking task runs to the end
/// either way, so the copy cannot complete without the cleanup that follows it.
async fn restore(app: &Shared, source: &str, permit: tokio::sync::SemaphorePermit<'static>) -> Result<(), anyhow::Error> {
    let (app, source) = (app.clone(), source.to_owned());
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let outcome = (|| -> anyhow::Result<()> {
            app.db.check_backup(&source)?;
            let staged = rusqlite::Connection::open(&source)?;
            staged.execute_batch(
                "BEGIN; DELETE FROM session; DELETE FROM webpush_subscription WHERE scope = 'admin'; COMMIT; PRAGMA wal_checkpoint(TRUNCATE);",
            )?;
            drop(staged);
            app.db.restore_from(&source)
        })();
        // SQLite writes a -wal and a -shm beside any file it opens in WAL mode,
        // and a plain copy of a running hub's database is exactly that. They are
        // removed when the connection closes cleanly; these three lines cover the
        // case where it does not.
        for leftover in [source.clone(), format!("{source}-wal"), format!("{source}-shm")] {
            let _ = std::fs::remove_file(leftover);
        }
        outcome?;
        // The handler that would report it may be gone, and the panel then shows
        // a failure; this line is the record that the database was replaced.
        info!("database restored from an uploaded backup");
        // A statement about where this hub is reachable from, which the file
        // cannot carry to a different machine; the operator confirms it again.
        app.db.set("origin_cdn_only", "off")?;
        // Agents authenticate at the handshake, and the tokens they hold may now
        // belong to different nodes, or to none. Dropping the senders ends those
        // loops; each reconnects against the restored database.
        app.agents.write().unwrap_or_else(|e| e.into_inner()).clear();
        // Held readings belong to the database just replaced.
        app.readings.lock().unwrap_or_else(|e| e.into_inner()).clear();
        invalidate_snapshot(&app);
        Ok(())
    })
    .await?
}

/// Drops history beyond the retention window and rebuilds the file around what
/// remains, which is the only way SQLite returns the space to the filesystem.
pub async fn db_vacuum(_: Admin, State(app): State<Shared>) -> Response {
    let keep = app.db.retention_days();
    let app = app.clone();
    // A rebuild of the whole file, holding the connection the agents write
    // through, so it belongs on a blocking thread.
    let done = tokio::task::spawn_blocking(move || {
        let pruned = app.db.prune(keep)?;
        app.db.vacuum().map(|freed| json!({"pruned": pruned, "freed": freed}))
    })
    .await;
    match done.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(result) => Json(result).into_response(),
        Err(e) => fail(e),
    }
}

/// Installs an uploaded theme archive, one chunk per request.
///
/// The archive lands in the themes directory under a name `valid_short` rejects,
/// so a partial upload is invisible to both the theme list and the public page.
/// Installation is performed by `frontend::install`, which unpacks to a staging
/// directory and publishes with a rename: the switch is atomic, and the page is
/// never served from a partially written directory.
pub async fn upload_theme(
    _: Admin,
    State(app): State<Shared>,
    Query(query): Query<ChunkRequest>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let Ok(permit) = THEME_APPLY.try_acquire() else {
        return answer(StatusCode::CONFLICT, "另一项主题安装正在应用");
    };
    let target = UploadTarget {
        slot: &THEME_UPLOAD,
        limit: MAX_THEME,
        incoming: app.themes.join(".upload.tar.gz").to_string_lossy().into_owned(),
        staged: app.themes.join(format!(".installing-{}.tar.gz", &random_token()[..16])).to_string_lossy().into_owned(),
    };
    let source = match accept_chunk(&app, &headers, query, body, target).await {
        Ok(UploadedChunk::Ready(source)) => source,
        Ok(UploadedChunk::Pending(received)) => return Json(json!({"received": received})).into_response(),
        Err(response) => return response,
    };

    // Off the runtime: gunzip plus a few thousand small writes. The archive is
    // removed on the same thread, which outlives a client that disconnects.
    let installed = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let installed = std::fs::File::open(&source)
            .map_err(anyhow::Error::from)
            .and_then(|file| crate::frontend::install(&app.themes, file, None));
        let _ = std::fs::remove_file(&source);
        installed
    })
    .await;
    match installed.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(theme) => Json(json!({"theme": theme})).into_response(),
        Err(e) => fail(e),
    }
}

/// The asset a theme repository publishes, and the only name the hub fetches: the
/// same `theme.tar.gz` the upload button accepts.
const ARCHIVE: &str = "theme.tar.gz";

/// How long a release lookup stands before the panel asks GitHub again, and how
/// long a failed one does. The short retry keeps one unreachable moment from
/// hiding an update for the rest of the day; the long one keeps a panel left
/// open on a screen to four lookups a day, well inside the 60 per hour an
/// unauthenticated caller is allowed.
const RELEASES_FRESH: i64 = 6 * 3600;
const RELEASES_RETRY: i64 = 600;

/// What is running here, and what is published. The agent's own version travels
/// in its hello and is already in the node list, so the panel compares the two
/// itself and names the nodes to upgrade.
///
/// Admin-only, and deliberately not part of `/api/me`: that route answers
/// anonymous callers, to whom the running hub version is not disclosed. Nothing
/// is fetched until an administrator opens the panel, so a hub whose panel is
/// never opened makes no outbound request.
pub async fn versions(_: Admin, State(app): State<Shared>) -> Json<Value> {
    let cached = app.releases.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let latest = if fresh_enough(&cached, Utc::now().timestamp()) {
        cached
    } else {
        // Both at once: one round trip of latency rather than two, and neither
        // lookup depends on the other.
        let (hub_repo, agent_repo) = (crate::hub_repo(), crate::agent_repo());
        let (hub, agent) =
            tokio::join!(latest_tag(&app, &hub_repo), latest_tag(&app, &agent_repo));
        let read = crate::Releases {
            read_at: Utc::now().timestamp(),
            hub: hub.unwrap_or_default(),
            agent: agent.unwrap_or_default(),
        };
        *app.releases.lock().unwrap_or_else(|e| e.into_inner()) = read.clone();
        read
    };
    Json(json!({
        "hub": env!("CARGO_PKG_VERSION"),
        // Empty where GitHub could not be reached, which the panel renders as no
        // update rather than as an error: a hub on a network that cannot reach
        // github.com is a supported deployment, not a fault to report.
        "hub_latest": latest.hub,
        "agent_latest": latest.agent,
        // Whether the navigation marks an update. It governs the mark alone: the
        // lookup runs either way, so the update page still answers when opened.
        "notice": app.db.get("update_notice").as_deref() != Some("off"),
    }))
}

/// Whether the cached lookup still answers. One that returned nothing is held
/// for [`RELEASES_RETRY`] instead, so a single unreachable moment does not hide
/// an update for the rest of the day.
fn fresh_enough(cached: &crate::Releases, now: i64) -> bool {
    let holds =
        if cached.hub.is_empty() || cached.agent.is_empty() { RELEASES_RETRY } else { RELEASES_FRESH };
    // A negative age is a clock set back since the lookup, not a fresh one.
    cached.read_at != 0 && (0..holds).contains(&(now - cached.read_at))
}

/// The tag of a repository's latest release, without its leading `v`, or None
/// where GitHub could not be read, which costs only the update notice.
async fn latest_tag(app: &App, repo: &str) -> Option<String> {
    let tag = latest_release(app, repo).await.ok()?.tag_name;
    Some(tag.strip_prefix('v').unwrap_or(&tag).to_owned())
}

/// The latest release of `owner/repo`. Unauthenticated: 60 requests per hour from
/// this address. GitHub returns 403 without a User-Agent. Never through the
/// panel's GitHub proxy, which most mirrors provide for release downloads alone.
async fn latest_release(app: &App, repo: &str) -> reqwest::Result<Release> {
    app.http
        .get(format!("https://api.github.com/repos/{repo}/releases/latest"))
        .header(header::USER_AGENT, "monitor-hub")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
}

/// The `<owner>/<repo>` a theme's `url` or an address pasted to install one
/// names, where it names a GitHub repository at all.
///
/// An allowlist rather than a filter. Every address the update and install paths
/// fetch is constructed from these two strings, so neither a manifest nor a pasted
/// address can direct the hub at a host it did not choose, which is why no
/// private-address check is needed here. The only host that is not github.com
/// is the GitHub proxy in the panel's settings, configured by the operator and
/// already used by the agent relay.
fn github_repo(url: &str) -> Option<(&str, &str)> {
    let (owner, rest) = url.strip_prefix("https://github.com/")?.split_once('/')?;
    // A link to a branch or a file is still a link to the repository, as is the
    // `?tab=readme-ov-file` or `#readme` a browser's address bar often carries;
    // neither part reaches the addresses built from the result.
    let repo = rest.split(['/', '?', '#']).next()?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    (path_segment(owner) && path_segment(repo)).then_some((owner, repo))
}

/// One URL path segment the hub will build a github.com address from: nothing
/// that opens a new segment, and nothing that escapes the current one.
fn path_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

/// Reinstalls one theme from the latest GitHub release of the repository its
/// manifest names.
///
/// The manifest supplies `<owner>/<repo>` and nothing more: the release is read
/// from api.github.com and the archive from github.com, both at addresses the hub
/// constructs itself, so no URL from the theme is ever followed. The installed
/// version is compared against the release tag first, which is all most
/// invocations do, making this also the check-for-updates action.
pub async fn update_theme(_: Admin, State(app): State<Shared>, Path(short): Path<String>) -> Response {
    match update(&app, &short).await {
        Ok((updated, version)) => Json(json!({"updated": updated, "version": version})).into_response(),
        Err(e) => fail(e),
    }
}

async fn update(app: &App, short: &str) -> Result<(bool, String), anyhow::Error> {
    let Some(installed) = crate::frontend::themes(app)?.into_iter().find(|theme| theme.short == short) else {
        refuse!("没有这个主题");
    };
    let Some((owner, repo)) = github_repo(&installed.url) else {
        refuse!("这个主题的 url 不是 https://github.com/<owner>/<repo>，只能手动上传新包");
    };
    let release = latest_theme(app, owner, repo).await?;

    // Tags read `v1.2.3` while manifests carry `1.2.3`. Equal means up to date;
    // anything else is installed, including a deliberate downgrade, since the
    // release is what the author published.
    let tag = &release.tag_name;
    if tag.strip_prefix('v').unwrap_or(tag) == installed.version {
        return Ok((false, installed.version));
    }
    // Constrained to the theme it may replace. The built-in theme has no
    // directory until this runs: updating it writes one, which then serves in
    // place of the embedded copy until it is deleted.
    let theme = fetch_theme(app, owner, repo, &release, Some(short)).await?;
    Ok((true, theme.version))
}

/// Installs a theme from the latest release of a GitHub repository the
/// administrator pastes, in place of downloading its `theme.tar.gz` and
/// uploading it.
///
/// The trust is that of an upload: either way the administrator vouches for the
/// repository. The address is read as an update reads a manifest's `url`, with
/// only `<owner>/<repo>` taken from it, so the hub still fetches from no host but
/// GitHub and the configured proxy.
pub async fn install_theme(_: Admin, State(app): State<Shared>, Json(body): Json<Repository>) -> Response {
    let url = body.url.trim();
    // A bare `github.com/...`, the form addresses are often passed along in.
    let url = if url.starts_with("github.com/") { format!("https://{url}") } else { url.to_owned() };
    let Some((owner, repo)) = github_repo(&url) else {
        return bad("填主题的 GitHub 仓库地址，形如 https://github.com/作者/仓库");
    };
    let release = match latest_theme(&app, owner, repo).await {
        Ok(release) => release,
        Err(e) => return fail(e),
    };
    match fetch_theme(&app, owner, repo, &release, None).await {
        Ok(theme) => Json(json!({"theme": theme})).into_response(),
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
pub struct Repository {
    url: String,
}

/// The latest release of a theme's repository, with GitHub's refusal put into
/// words the panel can show.
async fn latest_theme(app: &App, owner: &str, repo: &str) -> Result<Release, anyhow::Error> {
    use anyhow::Context;

    latest_release(app, &format!("{owner}/{repo}")).await.or_else(|e| {
        let why = match e.status().map(|s| s.as_u16()) {
            None if e.is_decode() => "GitHub 的回复无法识别，稍后再试",
            // A private repository answers the same as a missing one.
            Some(404) => "仓库不存在，或者还没有正式 release",
            // Unauthenticated callers get 60 requests an hour per address.
            Some(403 | 429) => "GitHub 限制了这台机器的请求次数，过一小时再试",
            Some(_) => "GitHub 接口出错，稍后再试",
            None => "hub 连不上 api.github.com，检查它的网络",
        };
        Err(e).context(crate::Shown(format!("读不到 {owner}/{repo} 的最新 release：{why}")))
    })
}

/// Downloads the `theme.tar.gz` of `release` and installs it; `expect` names
/// the theme it must replace, as for [`crate::frontend::install`].
async fn fetch_theme(
    app: &App,
    owner: &str,
    repo: &str,
    release: &Release,
    expect: Option<&str>,
) -> Result<crate::frontend::Theme, anyhow::Error> {
    use anyhow::Context;

    let tag = &release.tag_name;
    if !path_segment(tag) {
        refuse!("release 的 tag {tag:?} 不能出现在下载地址里");
    }
    // Checked here rather than by downloading and reading a 404: the asset name is
    // the contract, and stating so is the entire error message.
    if !release.assets.iter().any(|asset| asset.name == ARCHIVE) {
        refuse!("release {tag} 里没有 {ARCHIVE}");
    }

    // Through the panel's GitHub proxy when one is configured, the archive being
    // the part a blocked network cannot reach. The API call in `latest_theme` is
    // not proxied: most proxies front only releases, and a hub that cannot read
    // the tag still has the upload path.
    let direct = format!("https://github.com/{owner}/{repo}/releases/download/{tag}/{ARCHIVE}");
    let url = crate::proxied(app, direct.clone());
    let proxy = url != direct;
    let unreachable = || {
        crate::Shown(if proxy {
            format!("经 GitHub 代理下载 {ARCHIVE} 失败，换一个代理，或清空代理让 hub 直连")
        } else {
            format!("下载 {ARCHIVE} 失败：hub 连不上 github.com 时，在设置里填 GitHub 代理")
        })
    };
    let response = app
        .http
        .get(url)
        // With the release lookup's 15 s, this keeps the request inside the 100 s
        // Cloudflare waits for an origin before answering 524 itself: a download
        // too slow to finish is then reported as one, naming the proxy setting,
        // rather than as a hub that did not respond.
        .timeout(std::time::Duration::from_secs(75))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .with_context(unreachable)?;
    // The transfer stops at Content-Length, so checking it checks the body: a
    // header understating the archive cannot make more arrive. GitHub always
    // sends one; a proxy that omits it is refused rather than read unbounded.
    match response.content_length() {
        Some(size) if size <= MAX_THEME => {}
        Some(size) => {
            refuse!("主题包 {} MiB，超过 {} MiB 的上限", size / 1024 / 1024, MAX_THEME / 1024 / 1024)
        }
        None => refuse!("下载没有给出大小，无法确认它在 {} MiB 以内", MAX_THEME / 1024 / 1024),
    }
    let archive = response.bytes().await.with_context(unreachable)?;
    // Checked here as well as in `unpack`, whose answer is written for an upload.
    // A proxy answers with a page of its own -- a block notice, a sign-in wall --
    // under a 200.
    if !archive.starts_with(&crate::frontend::GZIP_MAGIC) {
        if proxy {
            refuse!("GitHub 代理返回的不是主题包，换一个代理，或清空代理让 hub 直连");
        }
        refuse!("release {tag} 里的 {ARCHIVE} 不是 gzip 格式，包本身有问题，请联系主题作者");
    }

    // Acquire the shared theme publish gate so GitHub install/update cannot race
    // with chunked uploads or deletes on the same theme directory.
    let Ok(permit) = THEME_APPLY.try_acquire() else {
        refuse!("另一项主题安装正在应用");
    };
    // The same unpacking, validation and atomic replace an upload undergoes.
    let (themes, expect) = (app.themes.clone(), expect.map(str::to_owned));
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        crate::frontend::install(&themes, std::io::Cursor::new(archive), expect.as_deref())
    })
    .await?
}

/// The thumbnail the theme list displays, where the theme provides one; the list
/// reports which do.
pub async fn theme_preview(_: Admin, State(app): State<Shared>, Path(short): Path<String>) -> Response {
    match crate::frontend::preview(&app.themes, &short) {
        // Not cached: reinstalling a theme under the same name also replaces the
        // image, and this is a panel-only request for a local file.
        Some(png) => {
            ([(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "no-cache")], png).into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Deletes an installed theme. Deleting the one in use is permitted: the public
/// page falls back to the built-in theme from the next request, the same path a
/// broken theme already takes, and leaving the setting intact means reinstalling
/// the theme restores it.
pub async fn delete_theme(_: Admin, State(app): State<Shared>, Path(short): Path<String>) -> Response {
    let Ok(_permit) = THEME_APPLY.try_acquire() else {
        return answer(StatusCode::CONFLICT, "另一项主题安装正在应用");
    };
    match crate::frontend::remove(&app.themes, &short) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => fail(e),
    }
}

/// Where a theme's saved settings live. Keyed by `short` in the database rather
/// than stored beside the theme, so updating, reinstalling or deleting the
/// theme leaves them in place, and a backup carries them.
fn theme_config_key(short: &str) -> String {
    format!("theme_config:{short}")
}

/// The settings saved for one theme in the panel: only the fields changed from
/// the defaults its `theme.json` declares, which the theme fills in itself.
/// Any theme may be named, installed or not, so a theme under development
/// reads its own settings from whichever hub it proxies to.
///
/// Anonymous, under the same condition as `/api/nodes`. One request is one
/// primary-key read answering at most 64 KiB, the router's body limit having
/// bounded the write. That is the cost class of `/api/me`, so there is no gate:
/// on a three-core hub (debug build), 120 concurrent requests for a 60 KiB
/// value held the panel's `/api/nodes` at a 230 ms median, against 160 ms
/// under the same load on `/api/me`.
///
/// A failed read answers 500 rather than `{}`: the panel saves on top of what
/// it reads, so an empty answer would erase every saved override.
pub async fn theme_config(
    State(app): State<Shared>,
    headers: HeaderMap,
    Path(short): Path<String>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    if !crate::frontend::valid_short(&short) {
        return cors_public(StatusCode::NOT_FOUND);
    }
    let res = match app.db.lookup(&theme_config_key(&short)) {
        Ok(saved) => {
            let saved = saved.unwrap_or_else(|| "{}".into());
            ([(header::CONTENT_TYPE, "application/json")], saved).into_response()
        }
        Err(e) => fail(e),
    };
    cors_public(res)
}

/// Replaces a theme's saved settings. Values are not checked against the
/// theme's declared fields: the theme must validate what it reads regardless,
/// since a value saved under one version of the theme meets the next.
pub async fn save_theme_config(
    _: Admin,
    State(app): State<Shared>,
    Path(short): Path<String>,
    Json(values): Json<serde_json::Map<String, Value>>,
) -> Response {
    if !crate::frontend::valid_short(&short) || !crate::frontend::selectable(&app, &short) {
        return bad("主题没有安装");
    }
    match app.db.set(&theme_config_key(&short), &Value::Object(values).to_string()) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => fail(e),
    }
}

pub async fn themes(_: Admin, State(app): State<Shared>) -> Response {
    match crate::frontend::themes(&app) {
        Ok(mut themes) => {
            // Reads each image to answer, as serving it would: a handful of
            // themes, each image capped at 8 MiB.
            for theme in &mut themes {
                theme.preview = crate::frontend::preview(&app.themes, &theme.short).is_some();
            }
            Json(json!({"themes": themes})).into_response()
        }
        Err(e) => fail(e),
    }
}

/// Every live session, with the caller's own marked.
///
/// `id` is the stored SHA-256 of the session token rather than the token itself:
/// it identifies a row without being presentable as a cookie.
pub async fn sessions(_: Admin, State(app): State<Shared>, headers: HeaderMap) -> Response {
    let mine = current_session(&headers);
    match app.db.sessions() {
        Ok(rows) => Json(
            rows.into_iter()
                .map(|(hash, expires_at)| {
                    json!({
                        "current": mine.as_deref() == Some(hash.as_str()),
                        "created_at": issued_at(expires_at),
                        "id": hash,
                    })
                })
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(e) => fail(e),
    }
}

/// Deleting a row that no longer exists is not an error: two panels open on the
/// same list both achieve the requested sign-out.
pub async fn delete_session(_: Admin, State(app): State<Shared>, Path(id): Path<String>) -> Response {
    match app.db.drop_session(&id) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => fail(e),
    }
}

pub async fn settings(
    _: Admin,
    State(app): State<Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
) -> Json<Value> {
    let mut out = serde_json::Map::new();
    // The address used by authentication and subscription throttles. Without a
    // valid proxy attestation this is always the transport peer.
    out.insert("your_address".into(), json!(client_ip(&app, &headers, peer.ip()).to_string()));
    out.insert("proxy_ip_secret_configured".into(), json!(app.proxy_ip_secret.is_some()));
    for key in READABLE_SETTINGS {
        out.insert((*key).to_owned(), json!(app.db.get(key).unwrap_or_default()));
    }
    // The one readable key with a default that also rejects the empty string:
    // `setting_error` below refuses "" and `save_settings` writes nothing when any
    // key fails, so answering "" for a hub where this was never set would have
    // the entire settings form rejected, naming a field that was never edited.
    // `retention_days()` already holds the default `prune` and the data page read,
    // so it answers here as well.
    out.insert("retention_days".into(), json!(app.db.retention_days().to_string()));
    if out.get("tsdb_compact").and_then(Value::as_str).is_none_or(str::is_empty) {
        out.insert("tsdb_compact".into(), json!("on"));
    }
    if out.get("rbl_enable").and_then(Value::as_str).is_none_or(str::is_empty) {
        out.insert("rbl_enable".into(), json!("off"));
    }
    if out.get("backup_schedule").and_then(Value::as_str).is_none_or(str::is_empty) {
        out.insert("backup_schedule".into(), json!("off"));
    }
    if out.get("backup_hour").and_then(Value::as_str).is_none_or(str::is_empty) {
        out.insert("backup_hour".into(), json!("3"));
    }
    if out.get("backup_target").and_then(Value::as_str).is_none_or(str::is_empty) {
        out.insert("backup_target".into(), json!("s3"));
    }
    out.insert(
        "backup_last_at".into(),
        json!(app.db.get("backup_last_at").and_then(|v| v.parse::<i64>().ok()).unwrap_or(0)),
    );
    let receipt = app.db.get("backup_last_receipt")
        .and_then(|value| serde_json::from_str::<Value>(&value).ok());
    out.insert(
        "backup_last_success_at".into(),
        json!(receipt.as_ref().and_then(|value| value["uploaded_at"].as_i64())
            .or_else(|| app.db.get("backup_last_success_at").and_then(|value| value.parse::<i64>().ok()))
            .unwrap_or_default()),
    );
    out.insert("backup_last_status".into(), json!(app.db.get("backup_last_status").unwrap_or_default()));
    if let Some(receipt) = receipt {
        for (name, field) in [
            ("backup_last_filename", "filename"),
            ("backup_last_sha256", "sha256"),
            ("backup_last_target", "target"),
        ] {
            out.insert(name.to_owned(), json!(receipt[field].as_str().unwrap_or_default()));
        }
    }
    for secret in [
        "backup_s3_secret_key",
        "backup_webdav_password",
        "backup_telegram_token",
        "backup_passphrase",
    ] {
        out.insert(
            format!("{secret}_set"),
            json!(app.db.get(secret).is_some_and(|v| !v.is_empty())),
        );
    }
    out.insert(
        "github_secret_set".into(),
        json!(app.db.get("github_client_secret").is_some_and(|v| !v.is_empty())),
    );
    out.insert(
        "oidc_client_secret_set".into(),
        json!(app.db.get("oidc_client_secret").is_some_and(|v| !v.is_empty())),
    );
    // Read-only here. A window is opened and closed through its own route, so the
    // key is always one the hub generated, and `save_settings` continues to refuse
    // both stored names.
    out.insert("register_key".into(), json!(app.db.get("register_key").unwrap_or_default()));
    out.insert("register_left".into(), json!(register_left(&app)));
    // What an unset `timezone` follows, and the offset dates follow now, for
    // the panel to set beside the browser's own.
    out.insert("timezone_system".into(), json!(Zone::system_name()));
    out.insert("timezone_offset".into(), json!(app.db.hub_zone().offset(Utc::now()).local_minus_utc()));
    out.insert("timezones".into(), json!(Zone::names()));
    let unresolved: Vec<String> = unresolved_zones(&app).into_iter().map(|(zone, _)| zone).collect();
    out.insert("timezones_unresolved".into(), json!(unresolved));
    crate::notify::settings(&app, &mut out);
    Json(Value::Object(out))
}

fn valid_site_url_setting(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let Ok(url) = reqwest::Url::parse(trimmed) else { return false };
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|h| !h.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
        && (url.path() == "/" || url.path().is_empty())
        && url.query().is_none()
        && url.fragment().is_none()
}

fn decode_b64_any(raw: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(s))
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(s))
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(s))
        .ok()
}

fn decode_pubkey_32(raw: &str) -> Option<[u8; 32]> {
    let s = raw.trim();
    if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        let vec = hex::decode(s).ok()?;
        return vec.try_into().ok();
    }
    decode_b64_any(s)?.try_into().ok()
}

fn decode_sig_64(raw: &str) -> Option<[u8; 64]> {
    let s = raw.trim();
    if s.len() == 128 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        let vec = hex::decode(s).ok()?;
        return vec.try_into().ok();
    }
    decode_b64_any(s)?.try_into().ok()
}

/// Why one setting cannot be stored, or `None` when it can.
///
/// Separate from the write below because every key is validated before any is
/// written: changing the password drops every session, and a 400 raised
/// afterwards -- on a later key, in whatever order the map iterates -- carries no
/// Set-Cookie, signing the admin out of every device through a password change
/// the UI reported as rejected.
fn setting_error(app: &App, key: &str, value: &Value) -> Option<String> {
    // Settings are stored as text. A caller sending the natural JSON type --
    // `{"public_page": false}`, `{"retention_days": 7}` -- is refused rather than
    // skipped, which would write nothing while the response reported success.
    let Some(value) = value.as_str() else { return Some(format!("设置 {key} 的值格式不对")) };
    match key {
        "theme" if !crate::frontend::selectable(app, value) => Some("主题没有安装".into()),
        // Housekeeping clamps whatever it reads, so an unparsable value would be
        // stored, echoed back, and silently mean the default indefinitely.
        "retention_days"
            if !value.parse::<i64>().is_ok_and(|d| (1..=db::MAX_RETENTION_DAYS).contains(&d)) =>
        {
            Some(format!("历史保留天数要在 1 到 {} 之间", db::MAX_RETENTION_DAYS))
        }
        // The hub fetches this URL itself, so it must be one: a scheme it cannot
        // speak turns every agent download into a 502 that says nothing about the
        // setting responsible.
        //
        // https only. What returns from this host is the agent binary, which
        // `install.sh` writes to /opt/monitor and starts on every node provisioned
        // here; over http:// anyone on the path between the hub and the mirror
        // chooses that binary, while the node still sees a valid TLS connection to
        // the hub.
        "github_proxy"
            if !(value.trim().is_empty() || crate::egress::public_https_url(value.trim()).is_some()) =>
        {
            Some("GitHub 代理必须是合法的公网 https:// 地址：agent 程序经它下载，再安装到每个节点".into())
        }
        "site_url" if !valid_site_url_setting(value) => {
            Some("站点公网地址要填 http:// 或 https:// 加域名/端口，不能带路径或参数".into())
        }
        "ops_pubkey" if !(value.trim().is_empty() || decode_pubkey_32(value).is_some()) => {
            Some("运维签名公钥必须是 32 字节 Ed25519 公钥（64 位十六进制或 Base64）".into())
        }
        "oidc_issuer" if !(value.trim().is_empty() || crate::auth::oidc_issuer_url(value.trim()).is_some()) => {
            Some("OIDC 发行者必须是无参数的公网 HTTPS URL".into())
        }
        "oidc_admin_subjects" if value.len() > 8192 || value.chars().any(char::is_control) => {
            Some("OIDC 管理员 sub 名单无效".into())
        }
        "oidc_auth_url" | "oidc_token_url" | "oidc_userinfo_url"
            if !(value.trim().is_empty() || crate::egress::public_https_url(value.trim()).is_some()) =>
        {
            Some("OIDC 端点地址必须是合法的公网 https:// URL".into())
        }
        "oidc_name" if value.chars().count() > 32 || value.chars().any(char::is_control) => {
            Some("OIDC 登录按钮名称最多 32 个字，不能含控制字符".into())
        }
        "favicon" | "touch_icon" if !value.is_empty() => {
            crate::frontend::site_icon(value).err().map(Into::into)
        }
        "admin_password" if value.len() < 12 => Some("密码至少 12 位".into()),
        "admin_password" => None,
        "origin_cdn_only" if !matches!(value, "" | "on" | "off") => {
            Some("代理客户端地址信任开关取值只能是 on 或 off".into())
        }
        "tsdb_compact" if !matches!(value, "" | "on" | "off") => {
            Some("Gorilla 时序压缩开关取值只能是 on 或 off".into())
        }
        "rbl_enable" if !matches!(value, "" | "on" | "off") => {
            Some("全局 RBL 巡检开关取值只能是 on 或 off".into())
        }
        "backup_passphrase" if !value.trim().is_empty() =>
            crate::backup_remote::validate_passphrase(value).err().map(|error| error.to_string()),
        "backup_schedule" if !matches!(value, "" | "off" | "daily" | "weekly") => {
            Some("自动备份计划只能是 off、daily 或 weekly".into())
        }
        "backup_hour" if !(value.is_empty() || value.parse::<u32>().is_ok_and(|h| h <= 23)) => {
            Some("自动备份执行整点要在 0 到 23 之间".into())
        }
        "backup_target" if !matches!(value, "" | "s3" | "webdav" | "telegram") => {
            Some("异地备份目标只能是 s3、webdav 或 telegram".into())
        }
        "backup_s3_endpoint" | "backup_webdav_url"
            if !(value.trim().is_empty() || crate::egress::public_https_url(value.trim()).is_some()) =>
        {
            Some("远端存储端点地址必须是合法的公网 https:// URL".into())
        }
        // An unchanged value passes: the whole settings card is saved at once,
        // and a stored zone the host has since lost would otherwise refuse every
        // other field with it.
        "timezone" if Zone::parse(value).is_none() && app.db.get("timezone").as_deref() != Some(value) => {
            Some(zone_refusal("时区要填 IANA 时区名，如 Asia/Shanghai；留空跟随系统").into())
        }
        k if k.starts_with("notify_") || matches!(k, "digest_schedule" | "digest_hour") => {
            crate::notify::setting_error(k, value)
        }
        k if READABLE_SETTINGS.contains(&k)
            || matches!(
                k,
                "github_client_secret"
                    | "oidc_client_secret"
                    | "backup_s3_secret_key"
                    | "backup_webdav_password"
                    | "backup_telegram_token"
                    | "backup_passphrase"
            ) =>
        {
            None
        }
        _ => Some(format!("没有这个设置项：{key}")),
    }
}

pub async fn save_settings(
    _: Admin,
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(map) = body.as_object() else { return bad("设置格式不对") };
    for (key, value) in map {
        if let Some(message) = setting_error(&app, key, value) {
            return bad(&message);
        }
    }
    // Set when the password changed: the change signs every session out, and the
    // caller receives a replacement rather than being logged out by it.
    let mut reissued = String::new();
    for (key, value) in map {
        let value = value.as_str().unwrap_or_default();
        if key == "admin_password" {
            let password = value.to_owned();
            let hashed = tokio::task::spawn_blocking(move || hash_password(&password))
                .await
                .map_err(anyhow::Error::from)
                .and_then(|r| r);
            match hashed.and_then(|h| {
                app.db.replace_password(&h)?;
                issue_password_session(&app, &headers, &h)
            }) {
                Ok(cookie) => reissued = cookie,
                Err(e) => return fail(e),
            }
            continue;
        }
        let saved = match key.as_str() {
            "github_allowed_users" => app.db.set_github_allowed(value),
            "site_url" => app.db.set(key, value.trim().trim_end_matches('/')),
            "ops_pubkey" => app.db.set(key, value.trim()),
            _ => app.db.set(key, crate::notify::stored(key, value)),
        };
        if let Err(e) = saved {
            return fail(e);
        }
    }
    with_cookies(Json(json!({"ok": true})), [reissued])
}

// ---- Public Status Pages (`/s/{slug}`), Incidents & RSS 2.0 ----

fn valid_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 48 || matches!(slug, "api" | "admin") {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes.iter().all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn xml_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 16);
    for ch in raw.chars().filter(|&c| !c.is_control() || matches!(c, '\n' | '\t')) {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

fn string_or_csv_vec<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let val = Option::<Value>::deserialize(d)?;
    match val {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s),
        Some(Value::Array(arr)) => {
            let parts: Vec<String> = arr
                .into_iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_owned()))
                .filter(|s| !s.is_empty())
                .collect();
            Ok(parts.join(","))
        }
        _ => Err(serde::de::Error::custom("expected string or array of strings")),
    }
}

fn id_vec_or_csv<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<i64>, D::Error> {
    let val = Option::<Value>::deserialize(d)?;
    match val {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                if let Some(id) = item.as_i64().or_else(|| item.as_str().and_then(|s| s.trim().parse().ok()))
                {
                    if id > 0 {
                        out.push(id);
                    }
                }
            }
            out.sort_unstable();
            out.dedup();
            Ok(out)
        }
        Some(Value::String(s)) => {
            let mut out: Vec<i64> = s
                .split(',')
                .filter_map(|p| p.trim().parse::<i64>().ok())
                .filter(|&id| id > 0)
                .collect();
            out.sort_unstable();
            out.dedup();
            Ok(out)
        }
        _ => Err(serde::de::Error::custom("expected array of node ids or CSV string")),
    }
}

fn default_show_matrix() -> bool {
    true
}

/// `GET /api/incidents`: global active/recent incidents for the main status page.
pub async fn public_incidents(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let full = !from_other_origin(&headers) && ViewerUser::from_headers(&app, &headers).is_some();
    if !full && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let now = Utc::now().timestamp();
    match app.db.public_incidents(None, now) {
        Ok(incidents) => cors_public(Json(json!({ "incidents": incidents }))),
        Err(e) => cors_public(fail(e)),
    }
}

/// `GET /api/status-pages/{slug}`: curated public status page payload.
pub async fn public_status_page(State(app): State<Shared>, Path(slug): Path<String>) -> Response {
    let slug = slug.trim().to_ascii_lowercase();
    if !valid_slug(&slug) {
        return cors_public(answer(StatusCode::NOT_FOUND, "状态页不存在"));
    }
    let page = match app.db.status_page_by_slug(&slug) {
        Ok(Some(p)) => p,
        Ok(None) => return cors_public(answer(StatusCode::NOT_FOUND, "状态页不存在")),
        Err(e) => return cors_public(fail(e)),
    };

    let now = Utc::now();
    let now_ts = now.timestamp();
    let incidents = match app.db.public_incidents(Some(&page.slug), now_ts) {
        Ok(rows) => rows,
        Err(e) => return cors_public(fail(e)),
    };

    let want_groups: Vec<&str> = page
        .groups
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let want_ids: std::collections::HashSet<i64> = page.node_ids.iter().copied().collect();
    let default_public = want_groups.is_empty() && want_ids.is_empty();

    let all_nodes = match app.db.nodes() {
        Ok(n) => n,
        Err(e) => return cors_public(fail(e)),
    };
    let traffic = app.db.all_traffic();
    let hub = app.db.hub_zone();
    let sla = sla_for_nodes(&app, now, &hub);

    let (nodes_json, allowed_ids, fleet_sla_30d) = {
        let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
        let none = Traffic::default();
        let mut out_nodes = Vec::new();
        let mut ids = std::collections::HashSet::new();
        let mut sla_sum = 0.0f64;
        let mut sla_count = 0usize;

        for n in &all_nodes {
            let matched = n.public
                && (default_public
                    || want_ids.contains(&n.id)
                    || (!n.group.is_empty() && want_groups.iter().any(|g| g.eq_ignore_ascii_case(&n.group))));
            if !matched {
                continue;
            }
            ids.insert(n.id);
            let node_sla = sla.get(&n.id).copied().unwrap_or((None, None));
            if let Some(pct) = node_sla.0 {
                sla_sum += pct;
                sla_count += 1;
            }
            let mut view = node_view(
                n,
                agents.get(&n.id),
                traffic.get(&n.id).unwrap_or(&none),
                node_sla,
                false,
                now,
                &hub,
                None,
            );
            if !page.show_hardware {
                view.price = 0.0;
                view.currency = "";
                view.billing_cycle = "";
                view.expires_at = None;
                view.expires_in = None;
                view.cpu_name = "";
                view.os = "";
                view.kernel = "";
                view.virt = "";
                if let Some(mv) = &mut view.metrics {
                    mv.strip_hardware = true;
                }
            }
            if let Ok(val) = serde_json::to_value(&view) {
                out_nodes.push(val);
            }
        }
        let fleet_sla = if sla_count > 0 {
            Some(((sla_sum * 100.0) / sla_count as f64).round() / 100.0)
        } else {
            None
        };
        (out_nodes, ids, fleet_sla)
    };

    let matrix = if page.show_matrix && !allowed_ids.is_empty() {
        if let Ok(_permit) = HISTORY_GATE.try_acquire() {
            let hub_app = app.clone();
            tokio::task::spawn_blocking(move || {
                hub_app.db.latency_matrix_filtered(24, false, now_ts, Some(&allowed_ids))
            })
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(Value::Null)
        } else {
            Value::Null
        }
    } else {
        Value::Null
    };

    // Sanitized public HTTPS/SSL domain watches (strips resolved IPs and internal errors)
    let domain_watches: Vec<Value> = app
        .db
        .domain_watches()
        .unwrap_or_default()
        .into_iter()
        .map(|w| {
            let ok = w.chain_ok.unwrap_or(true)
                && w.dns_ok.unwrap_or(true)
                && w.last_error.is_empty()
                && w.cert_days.is_none_or(|d| d > 0);
            json!({
                "id": w.id,
                "name": w.name,
                "domain": w.domain,
                "port": w.port,
                "cert_days": w.cert_days,
                "domain_days": w.domain_days,
                "chain_ok": w.chain_ok,
                "dns_ok": w.dns_ok,
                "ok": ok,
                "last_check_at": w.last_check_at,
            })
        })
        .collect();

    cors_public(Json(json!({
        "page": {
            "id": page.id,
            "slug": page.slug,
            "title": page.title,
            "subtitle": page.subtitle,
            "logo_url": page.logo_url,
            "custom_domain": page.custom_domain,
            "show_hardware": page.show_hardware,
            "show_matrix": page.show_matrix,
        },
        "fleet_sla_30d": fleet_sla_30d,
        "nodes": nodes_json,
        "incidents": incidents,
        "domain_watches": domain_watches,
        "matrix": matrix,
    })))
}

/// `GET /api/status-pages/_host`: resolves the status page mapped to the
/// incoming `Host` header (`custom_domain` CNAME).
pub async fn status_page_by_host(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let raw_host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let (host, _) = split_host_port(raw_host);
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return cors_public(answer(StatusCode::NOT_FOUND, "未绑定自定义域名状态页"));
    }
    match app.db.status_page_by_domain(&host) {
        Ok(Some(page)) => public_status_page(State(app), Path(page.slug)).await,
        Ok(None) => cors_public(answer(StatusCode::NOT_FOUND, "未绑定自定义域名状态页")),
        Err(e) => cors_public(fail(e)),
    }
}

/// `GET /api/status-pages/{slug}/rss.xml`: RSS 2.0 incident feed for `/s/{slug}`.
pub async fn status_page_rss(
    State(app): State<Shared>,
    headers: HeaderMap,
    Path(slug): Path<String>,
) -> Response {
    let slug = slug.trim().to_ascii_lowercase();
    if !valid_slug(&slug) {
        return cors_public(answer(StatusCode::NOT_FOUND, "状态页不存在"));
    }
    let page = match app.db.status_page_by_slug(&slug) {
        Ok(Some(p)) => p,
        Ok(None) => return cors_public(answer(StatusCode::NOT_FOUND, "状态页不存在")),
        Err(e) => return cors_public(fail(e)),
    };
    let now_ts = Utc::now().timestamp();
    let incidents = match app.db.public_incidents(Some(&page.slug), now_ts) {
        Ok(rows) => rows,
        Err(e) => return cors_public(fail(e)),
    };

    let base_url = if !app.site.is_empty() {
        app.site.trim_end_matches('/').to_owned()
    } else if let Some(configured) = app.db.get("site_url").filter(|s| !s.trim().is_empty()) {
        configured.trim().trim_end_matches('/').to_owned()
    } else if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()).filter(|h| !h.is_empty())
    {
        let scheme = if app.secure_cookies(&headers) { "https" } else { "http" };
        format!("{scheme}://{host}")
    } else {
        "https://localhost".to_owned()
    };

    let page_link = format!("{base_url}/s/{}", page.slug);
    let subtitle = if page.subtitle.trim().is_empty() {
        format!("{} 状态订阅", page.title)
    } else {
        page.subtitle.clone()
    };
    let build_date = Utc::now().to_rfc2822();

    let mut items_xml = String::new();
    for inc in &incidents {
        let pub_date = DateTime::from_timestamp(inc.created_at, 0)
            .unwrap_or_else(Utc::now)
            .to_rfc2822();
        let item_title = xml_escape(&format!("[{} / {}] {}", inc.severity, inc.status, inc.title));
        let item_desc = xml_escape(&inc.body);
        let item_link = xml_escape(&page_link);
        let guid = format!("rustprobe-incident-{}-{}", inc.id, inc.updated_at);
        items_xml.push_str(&format!(
            "    <item>\n      <title>{item_title}</title>\n      <link>{item_link}</link>\n      <description>{item_desc}</description>\n      <pubDate>{pub_date}</pubDate>\n      <guid isPermaLink=\"false\">{guid}</guid>\n    </item>\n"
        ));
    }

    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <rss version=\"2.0\">\n  \
           <channel>\n    \
             <title>{}</title>\n    \
             <link>{}</link>\n    \
             <description>{}</description>\n    \
             <lastBuildDate>{}</lastBuildDate>\n\
             {}\
           </channel>\n\
         </rss>\n",
        xml_escape(&page.title),
        xml_escape(&page_link),
        xml_escape(&subtitle),
        xml_escape(&build_date),
        items_xml,
    );

    cors_public(([(header::CONTENT_TYPE, "application/rss+xml; charset=utf-8")], xml))
}

#[derive(Deserialize)]
pub struct StatusPageBody {
    pub(crate) slug: String,
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) subtitle: String,
    #[serde(default)]
    pub(crate) logo_url: String,
    #[serde(default)]
    pub(crate) custom_domain: String,
    #[serde(default, deserialize_with = "string_or_csv_vec")]
    pub(crate) groups: String,
    #[serde(default, deserialize_with = "id_vec_or_csv")]
    pub(crate) node_ids: Vec<i64>,
    #[serde(default)]
    pub(crate) show_hardware: bool,
    #[serde(default = "default_show_matrix")]
    pub(crate) show_matrix: bool,
}

pub(crate) fn validate_status_page(body: StatusPageBody) -> Result<db::StatusPageInput, &'static str> {
    let slug = body.slug.trim().to_ascii_lowercase();
    if !valid_slug(&slug) {
        return Err("状态页路径 slug 只能包含小写字母、数字和连字符（1-48 位，首字符为字母或数字）");
    }
    let title = body.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > 80 || title.chars().any(char::is_control) {
        return Err("状态页标题不能为空，最多 80 个字，且不能含控制字符");
    }
    let subtitle = body.subtitle.trim().to_owned();
    if subtitle.chars().count() > 200 || subtitle.chars().any(char::is_control) {
        return Err("状态页副标题最多 200 个字，不能含控制字符");
    }
    let logo_url = body.logo_url.trim().to_owned();
    if !logo_url.is_empty() {
        let valid_logo = logo_url.len() <= 2048
            && !logo_url.chars().any(char::is_control)
            && (logo_url.starts_with("https://")
                || (logo_url.starts_with('/') && !logo_url.starts_with("//"))
                || logo_url.starts_with("data:image/png;base64,")
                || logo_url.starts_with("data:image/jpeg;base64,")
                || logo_url.starts_with("data:image/webp;base64,"));
        if !valid_logo {
            return Err("Logo 地址必须是 https:// 链接、站内相对路径或 PNG/JPEG/WebP 图标");
        }
    }
    let custom_domain = body
        .custom_domain
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if !custom_domain.is_empty() {
        let ok = custom_domain.len() <= 253
            && custom_domain.contains('.')
            && !custom_domain.contains('/')
            && !custom_domain.contains(':')
            && custom_domain
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'));
        if !ok {
            return Err("自定义域名格式不合法（请填写类似 status.example.com 的纯域名）");
        }
    }
    let groups: String = body
        .groups
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(",");
    if groups.len() > 512 || groups.chars().any(char::is_control) {
        return Err("状态页分组列表过长或包含控制字符");
    }
    if body.node_ids.len() > 500 {
        return Err("单个状态页最多关联 500 个指定节点");
    }
    Ok(db::StatusPageInput {
        slug,
        title,
        subtitle,
        logo_url,
        groups,
        node_ids: body.node_ids,
        show_hardware: body.show_hardware,
        show_matrix: body.show_matrix,
        custom_domain,
    })
}

pub async fn admin_list_status_pages(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.status_pages() {
        Ok(pages) => Json(json!({ "pages": pages })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn admin_create_status_page(
    _: Admin,
    State(app): State<Shared>,
    body: Result<Json<StatusPageBody>, JsonRejection>,
) -> Response {
    let Ok(Json(raw)) = body else { return bad("状态页参数格式不对") };
    let input = match validate_status_page(raw) {
        Ok(i) => i,
        Err(msg) => return bad(msg),
    };
    match app.db.create_status_page(&input) {
        Ok(id) => Json(json!({ "ok": true, "id": id })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn admin_update_status_page(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<StatusPageBody>, JsonRejection>,
) -> Response {
    let Ok(Json(raw)) = body else { return bad("状态页参数格式不对") };
    let input = match validate_status_page(raw) {
        Ok(i) => i,
        Err(msg) => return bad(msg),
    };
    match app.db.update_status_page(id, &input) {
        Ok(true) => Json(json!({ "ok": true, "id": id })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "状态页不存在"),
        Err(e) => fail(e),
    }
}

pub async fn admin_delete_status_page(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    match app.db.delete_status_page(id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "状态页不存在"),
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
pub struct IncidentBody {
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    severity: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    page_slug: String,
    #[serde(default, deserialize_with = "id_vec_or_csv")]
    node_ids: Vec<i64>,
}

fn validate_incident(raw: IncidentBody) -> Result<db::IncidentInput, &'static str> {
    let title = raw.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > 120 || title.chars().any(char::is_control) {
        return Err("事件标题不能为空，最多 120 个字，不能含控制字符");
    }
    let content = if !raw.body.trim().is_empty() { raw.body } else { raw.message };
    let body = content.trim().to_owned();
    if body.chars().count() > 4000
        || body.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err("事件详情最多 4000 个字，不能含非法控制字符");
    }
    let sev_raw = raw.severity.trim().to_ascii_lowercase();
    let severity = match sev_raw.as_str() {
        "" | "warning" | "minor" => "warning",
        "info" | "notice" => "info",
        "critical" | "major" => "critical",
        "maintenance" => "maintenance",
        _ => return Err("事件级别只能是 info、warning、critical 或 maintenance"),
    }
    .to_owned();
    let st_raw = raw.status.trim().to_ascii_lowercase();
    let status = match st_raw.as_str() {
        "" | "investigating" => "investigating",
        "identified" => "identified",
        "monitoring" => "monitoring",
        "scheduled" | "maintenance" => "scheduled",
        "resolved" => "resolved",
        _ => return Err("事件状态只能是 investigating、identified、monitoring、scheduled 或 resolved"),
    }
    .to_owned();
    let page_slug = raw.page_slug.trim().to_ascii_lowercase();
    if !page_slug.is_empty() && !valid_slug(&page_slug) {
        return Err("关联状态页 slug 格式不合法");
    }
    if raw.node_ids.len() > 500 {
        return Err("关联节点过多");
    }
    Ok(db::IncidentInput {
        title,
        body,
        severity,
        status,
        page_slug,
        node_ids: raw.node_ids,
    })
}

pub async fn admin_list_incidents(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.incidents() {
        Ok(incidents) => Json(json!({ "incidents": incidents })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn admin_create_incident(
    _: Admin,
    State(app): State<Shared>,
    body: Result<Json<IncidentBody>, JsonRejection>,
) -> Response {
    let Ok(Json(raw)) = body else { return bad("事件参数格式不对") };
    let input = match validate_incident(raw) {
        Ok(i) => i,
        Err(msg) => return bad(msg),
    };
    match app.db.create_incident(&input) {
        Ok(id) => {
            crate::notify::fanout_incident(
                app.clone(),
                input.page_slug,
                input.title,
                input.status,
                input.severity,
                input.body,
            );
            Json(json!({ "ok": true, "id": id })).into_response()
        }
        Err(e) => fail(e),
    }
}

pub async fn admin_update_incident(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<IncidentBody>, JsonRejection>,
) -> Response {
    let Ok(Json(raw)) = body else { return bad("事件参数格式不对") };
    let input = match validate_incident(raw) {
        Ok(i) => i,
        Err(msg) => return bad(msg),
    };
    match app.db.update_incident(id, &input) {
        Ok(true) => {
            crate::notify::fanout_incident(
                app.clone(),
                input.page_slug,
                input.title,
                input.status,
                input.severity,
                input.body,
            );
            Json(json!({ "ok": true, "id": id })).into_response()
        }
        Ok(false) => answer(StatusCode::NOT_FOUND, "事件不存在"),
        Err(e) => fail(e),
    }
}

pub async fn admin_delete_incident(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    match app.db.delete_incident(id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "事件不存在"),
        Err(e) => fail(e),
    }
}

#[derive(Deserialize)]
pub struct StatusSubscribeBody {
    #[serde(default)]
    kind: String,
    target: String,
}

fn allow_public_status_subscription(app: &App, headers: &HeaderMap, peer: IpAddr) -> bool {
    static ATTEMPTS: std::sync::OnceLock<crate::auth::Throttle> = std::sync::OnceLock::new();
    ATTEMPTS.get_or_init(Default::default).allow_attempt(client_ip(app, headers, peer))
}

/// `OPTIONS /api/status-pages/{slug}/subscribe`: CORS preflight for cross-origin
/// custom-domain status page webhook subscriptions.
pub async fn subscribe_status_page_preflight() -> Response {
    (
        StatusCode::NO_CONTENT,
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::ACCESS_CONTROL_ALLOW_METHODS, "POST, OPTIONS"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "Content-Type"),
        ],
    )
        .into_response()
}

/// `POST /api/status-pages/{slug}/subscribe`: visitor self-service webhook subscription.
pub async fn subscribe_status_page(
    State(app): State<Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Path(slug): Path<String>,
    body: Result<Json<StatusSubscribeBody>, JsonRejection>,
) -> Response {
    let slug = slug.trim().to_ascii_lowercase();
    if !valid_slug(&slug) {
        return cors_public(answer(StatusCode::NOT_FOUND, "状态页不存在"));
    }
    match app.db.status_page_by_slug(&slug) {
        Ok(Some(_)) => {}
        Ok(None) => return cors_public(answer(StatusCode::NOT_FOUND, "状态页不存在")),
        Err(e) => return cors_public(fail(e)),
    }
    let Ok(Json(raw)) = body else { return cors_public(bad("订阅参数格式不对")) };
    let kind = raw.kind.trim().to_ascii_lowercase();
    let kind = if kind.is_empty() { "webhook" } else { kind.as_str() };
    if kind != "webhook" {
        return cors_public(bad("目前仅支持 webhook 类型的故障通知订阅"));
    }
    let target = raw.target.trim();
    if target.len() > 1024 || crate::egress::public_https_url(target).is_none() {
        return cors_public(bad("请输入合法的公网 HTTPS Webhook 地址"));
    }
    if !allow_public_status_subscription(&app, &headers, peer.ip()) {
        return cors_public(answer(StatusCode::TOO_MANY_REQUESTS, "订阅次数过多，请稍后再试"));
    }
    match app.db.create_status_subscriber_from_client(&slug, kind, target, client_ip(&app, &headers, peer.ip())) {
        Ok(id) => cors_public(Json(json!({ "ok": true, "id": id }))),
        Err(e) => cors_public(fail(e)),
    }
}

pub async fn admin_list_status_subscribers(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.status_subscribers(None) {
        Ok(subscribers) => Json(json!({ "subscribers": subscribers })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn admin_delete_status_subscriber(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    match app.db.delete_status_subscriber(id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "订阅记录不存在"),
        Err(e) => fail(e),
    }
}

// ---- B7: Passive Heartbeat Push Monitors (`/api/push/{token}`) ----

#[derive(Deserialize)]
pub struct PushMonitorBody {
    name: String,
    #[serde(default)]
    group_name: String,
    #[serde(default = "default_push_interval")]
    interval_secs: i64,
    #[serde(default = "default_push_grace")]
    grace_secs: i64,
    #[serde(default = "default_true_flag")]
    notify: bool,
    #[serde(default)]
    public: bool,
    #[serde(default)]
    node_id: Option<i64>,
    #[serde(default)]
    chain: String,
    #[serde(default = "default_alert_after")]
    alert_after: i64,
}

fn default_push_interval() -> i64 {
    300
}

fn default_push_grace() -> i64 {
    60
}

fn default_true_flag() -> bool {
    true
}

fn default_alert_after() -> i64 {
    3
}

fn parse_push_monitor_body(raw: PushMonitorBody) -> Result<db::PushMonitorInput, Response> {
    let name = raw.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(bad("监控名称不能为空，最多 80 个字，不能含控制字符"));
    }
    let group_name = raw.group_name.trim().to_owned();
    if group_name.chars().count() > 64 || group_name.chars().any(char::is_control) {
        return Err(bad("分组名称过长或包含控制字符"));
    }
    let chain = raw.chain.trim().to_owned();
    if chain.chars().count() > 200 || chain.chars().any(char::is_control) {
        return Err(bad("链路说明最多 200 个字，不能含控制字符"));
    }
    let node_id = match raw.node_id {
        None => None,
        Some(id) if id > 0 => Some(id),
        Some(_) => return Err(bad("关联节点 ID 无效")),
    };
    Ok(db::PushMonitorInput {
        name,
        group_name,
        interval_secs: raw.interval_secs.clamp(15, 30 * 86_400),
        grace_secs: raw.grace_secs.clamp(5, 86_400),
        notify: raw.notify,
        public: raw.public,
        node_id,
        chain,
        alert_after: raw.alert_after.clamp(1, 20),
    })
}

#[derive(Deserialize)]
pub struct PushPingQuery {
    #[serde(default)]
    status: String,
    #[serde(default)]
    ping: Option<i64>,
    #[serde(default)]
    msg: String,
    #[serde(default)]
    node: String,
    #[serde(default)]
    title: String,
}

#[derive(Deserialize)]
pub struct PushHistoryQuery {
    #[serde(default = "default_push_history_hours")]
    hours: i64,
}

fn default_push_history_hours() -> i64 {
    24
}

pub async fn list_push_monitors(user: ViewerUser, State(app): State<Shared>) -> Response {
    let reveal = user.0.role == "admin";
    match app.db.push_monitors(reveal) {
        Ok(mut monitors) => {
            monitors.retain(|monitor| user.0.allows_group(&monitor.group_name));
            Json(json!({ "monitors": monitors })).into_response()
        }
        Err(e) => fail(e),
    }
}

pub async fn create_push_monitor(
    _: Admin,
    State(app): State<Shared>,
    body: Result<Json<PushMonitorBody>, JsonRejection>,
) -> Response {
    let Ok(Json(raw)) = body else { return bad("被动心跳监控参数格式不对") };
    let input = match parse_push_monitor_body(raw) {
        Ok(input) => input,
        Err(resp) => return resp,
    };
    if let Some(nid) = input.node_id {
        match app.db.node(nid) {
            Ok(Some(_)) => {}
            Ok(None) => return bad("关联节点不存在"),
            Err(e) => return fail(e),
        }
    }
    match app.db.create_push_monitor(&input) {
        Ok((id, token)) => Json(json!({
            "ok": true,
            "id": id,
            "token": token,
            "push_url": format!("/api/push/{token}"),
        }))
        .into_response(),
        Err(e) => fail(e),
    }
}

pub async fn update_push_monitor(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<PushMonitorBody>, JsonRejection>,
) -> Response {
    let Ok(Json(raw)) = body else { return bad("被动心跳监控参数格式不对") };
    let input = match parse_push_monitor_body(raw) {
        Ok(input) => input,
        Err(resp) => return resp,
    };
    if let Some(nid) = input.node_id {
        match app.db.node(nid) {
            Ok(Some(_)) => {}
            Ok(None) => return bad("关联节点不存在"),
            Err(e) => return fail(e),
        }
    }
    match app.db.update_push_monitor(id, &input) {
        Ok(true) => Json(json!({ "ok": true, "id": id })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "被动心跳监控不存在"),
        Err(e) => fail(e),
    }
}

pub async fn delete_push_monitor(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match app.db.delete_push_monitor(id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "被动心跳监控不存在"),
        Err(e) => fail(e),
    }
}

/// `GET /api/push-monitors/public`: public E2E link-health push monitors with
/// 60-bar sparkline and 1h statistics. Never exposes `token` or `push_url`.
pub async fn public_push_monitors(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let authed_viewer = viewer.is_some();
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return cors_public(answer(StatusCode::SERVICE_UNAVAILABLE, "查询状态的请求太多，稍后再试"));
    };
    let now = Utc::now().timestamp();
    let built = tokio::task::spawn_blocking(move || {
        let full = viewer.is_some();
        let scope = match &viewer {
            Some(ViewerUser(meta)) if meta.role != "admin" => Some(meta),
            _ => None,
        };
        app.db.public_push_monitors(now, full, scope)
    })
    .await;
    let res = match built.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(monitors) => Json(json!({ "monitors": monitors })).into_response(),
        Err(e) => fail(e),
    };
    if authed_viewer { res } else { cors_public(res) }
}

/// `GET /api/push-monitors/{id}/history?hours=24`: time-windowed sample history
/// and percentile/loss statistics for one push monitor. Never exposes `token`.
pub async fn push_monitor_history(
    State(app): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Query(q): Query<PushHistoryQuery>,
) -> Response {
    let viewer = ViewerUser::from_headers(&app, &headers);
    if viewer.is_none() && !app.public_page() {
        return cors_public(answer(StatusCode::UNAUTHORIZED, "需要登录后查看"));
    }
    let authed_viewer = viewer.is_some();
    let Ok(_permit) = HISTORY_GATE.try_acquire() else {
        return cors_public(answer(StatusCode::SERVICE_UNAVAILABLE, "查询历史的请求太多，稍后再试"));
    };
    let hours = q.hours.clamp(1, 168);
    let now = Utc::now().timestamp();
    let built = tokio::task::spawn_blocking(move || {
        let allow_private = match &viewer {
            Some(ViewerUser(meta)) if meta.role == "admin" => true,
            Some(ViewerUser(meta)) => {
                let Some(m) = app.db.push_monitor(id, false)? else {
                    return anyhow::Ok(None);
                };
                if !meta.allows_group(&m.group_name) {
                    return anyhow::Ok(None);
                }
                true
            }
            None => false,
        };
        app.db.push_monitor_history(id, hours, now, allow_private)
    })
    .await;
    let res = match built.map_err(|e| anyhow::anyhow!(e)).and_then(|r| r) {
        Ok(Some(body)) => Json(body).into_response(),
        Ok(None) => answer(StatusCode::NOT_FOUND, "被动心跳监控不存在"),
        Err(e) => fail(e),
    };
    if authed_viewer { res } else { cors_public(res) }
}

/// `GET|POST /api/push/{token}`: external cron/backup script heartbeat check-in.
pub async fn push_heartbeat(
    State(app): State<Shared>,
    Path(token): Path<String>,
    Query(q): Query<PushPingQuery>,
) -> Response {
    let status = match q.status.trim().to_ascii_lowercase().as_str() {
        "" | "ok" | "up" => "ok",
        "fail" | "down" | "err" | "error" | "timeout" | "critical" => "fail",
        _ => return cors_public(bad("status 仅支持 ok / fail")),
    };
    let ping = q.ping.map(|v| v.clamp(0, 600_000));
    let msg: String = q.msg.trim().chars().filter(|c| !c.is_control()).take(200).collect();
    let node_name: String = q.node.trim().chars().filter(|c| !c.is_control()).take(64).collect();
    let title: String = q.title.trim().chars().filter(|c| !c.is_control()).take(80).collect();
    let now = Utc::now().timestamp();
    let app_for_write = app.clone();
    let tok_owned = token.trim().to_owned();
    let msg_for_write = msg.clone();
    let recorded = tokio::task::spawn_blocking(move || {
        let node_opt = (!node_name.is_empty()).then_some(node_name.as_str());
        let title_opt = (!title.is_empty()).then_some(title.as_str());
        app_for_write.db.record_push_ping_with_options(
            &tok_owned,
            status,
            ping,
            &msg_for_write,
            node_opt,
            title_opt,
            now,
        )
    })
    .await
    .map_err(|e| anyhow::anyhow!(e))
    .and_then(|r| r);
    match recorded {
        Ok(Some((m, prev_down, should_alert_fail))) => {
            if prev_down > 0 && status == "ok" && m.notify && app.db.get("notify_push").as_deref() != Some("off")
            {
                crate::notify::emit(
                    &app,
                    "push_ok",
                    &m.name,
                    &m.group_name,
                    format!("🟢 被动心跳已恢复：{}", m.name),
                    format!("监控项「{}」已重新上报正常心跳。", m.name),
                );
            } else if should_alert_fail && m.notify && app.db.get("notify_push").as_deref() != Some("off") {
                crate::notify::emit(
                    &app,
                    "push",
                    &m.name,
                    &m.group_name,
                    format!("🔴 被动心跳上报异常：{}", m.name),
                    if msg.is_empty() {
                        format!("监控项「{}」连续 {} 次报告执行失败。", m.name, m.fail_streak)
                    } else {
                        format!("监控项「{}」连续 {} 次报告异常：{}", m.name, m.fail_streak, msg)
                    },
                );
            }
            cors_public(Json(json!({ "ok": true, "status": status })))
        }
        Ok(None) => cors_public(answer(StatusCode::NOT_FOUND, "无效的心跳令牌")),
        Err(e) => cors_public(fail(e)),
    }
}

// ---- Scoped API Keys, Prometheus `/api/metrics` & OpenAPI `/api/v1/fleet` ----

fn authorized_for_scope(app: &App, headers: &HeaderMap, scope: &str) -> bool {
    if !from_other_origin(headers) && authed(app, headers) {
        return true;
    }
    let Some(token) = agent_ws::bearer(headers) else {
        return false;
    };
    app.db.verify_api_key(token, scope).unwrap_or(false)
}

#[derive(Deserialize)]
pub struct CreateApiKeyBody {
    name: String,
    #[serde(default, deserialize_with = "string_or_csv_vec")]
    scopes: String,
}

pub async fn list_api_keys(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.api_keys() {
        Ok(keys) => Json(json!({ "keys": keys })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn create_api_key(
    _: Admin,
    State(app): State<Shared>,
    body: Result<Json<CreateApiKeyBody>, JsonRejection>,
) -> Response {
    let Ok(Json(raw)) = body else { return bad("API Key 参数格式不对") };
    let name = raw.name.trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return bad("API Key 名称不能为空，最多 64 个字，不能含控制字符");
    }
    let mut parsed_scopes = Vec::new();
    for part in raw.scopes.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let lower = part.to_ascii_lowercase();
        if !matches!(lower.as_str(), "metrics" | "read" | "widget") {
            return bad("API Key 权限范围只能包含 metrics、read 和 widget");
        }
        if !parsed_scopes.contains(&lower) {
            parsed_scopes.push(lower);
        }
    }
    if parsed_scopes.is_empty() {
        parsed_scopes.push("metrics".to_owned());
        parsed_scopes.push("read".to_owned());
    }
    let scopes_csv = parsed_scopes.join(",");
    match app.db.create_api_key(name, &scopes_csv) {
        Ok(created) => Json(created).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn delete_api_key(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match app.db.delete_api_key(id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "API Key 不存在"),
        Err(e) => fail(e),
    }
}

fn prom_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            c if c.is_control() => {}
            other => out.push(other),
        }
    }
    out
}

/// `GET /api/metrics`: Prometheus text exposition endpoint (`metrics` scope or Admin).
pub async fn prometheus_metrics(State(app): State<Shared>, headers: HeaderMap) -> Response {
    if !authorized_for_scope(&app, &headers, "metrics") {
        return answer(StatusCode::UNAUTHORIZED, "需要有效的 API Key (metrics) 或管理员登录");
    }
    let nodes = match app.db.nodes() {
        Ok(n) => n,
        Err(e) => return fail(e),
    };
    let traffic = app.db.all_traffic();
    let now = Utc::now();
    let hub = app.db.hub_zone();
    let sla = sla_for_nodes(&app, now, &hub);

    let mut out = String::with_capacity(nodes.len() * 512 + 1024);
    out.push_str("# HELP rustprobe_hub_info Hub version info.\n# TYPE rustprobe_hub_info gauge\n");
    out.push_str(&format!(
        "rustprobe_hub_info{{version=\"{}\"}} 1\n",
        prom_escape(env!("CARGO_PKG_VERSION"))
    ));
    out.push_str("# HELP rustprobe_node_online Whether the node is currently connected (1 = online, 0 = offline).\n# TYPE rustprobe_node_online gauge\n");
    out.push_str("# HELP rustprobe_node_cpu_percent Current CPU usage percent.\n# TYPE rustprobe_node_cpu_percent gauge\n");
    out.push_str("# HELP rustprobe_node_memory_used_bytes Current memory used in bytes.\n# TYPE rustprobe_node_memory_used_bytes gauge\n");
    out.push_str("# HELP rustprobe_node_memory_total_bytes Total memory capacity in bytes.\n# TYPE rustprobe_node_memory_total_bytes gauge\n");
    out.push_str("# HELP rustprobe_node_disk_used_bytes Current disk used in bytes.\n# TYPE rustprobe_node_disk_used_bytes gauge\n");
    out.push_str("# HELP rustprobe_node_disk_total_bytes Total disk capacity in bytes.\n# TYPE rustprobe_node_disk_total_bytes gauge\n");
    out.push_str("# HELP rustprobe_node_network_rx_bytes_per_sec Current inbound network rate in bytes/sec.\n# TYPE rustprobe_node_network_rx_bytes_per_sec gauge\n");
    out.push_str("# HELP rustprobe_node_network_tx_bytes_per_sec Current outbound network rate in bytes/sec.\n# TYPE rustprobe_node_network_tx_bytes_per_sec gauge\n");
    out.push_str("# HELP rustprobe_node_traffic_month_used_bytes Current billing period metered traffic in bytes.\n# TYPE rustprobe_node_traffic_month_used_bytes gauge\n");
    out.push_str("# HELP rustprobe_node_traffic_limit_bytes Configured billing period traffic cap in bytes.\n# TYPE rustprobe_node_traffic_limit_bytes gauge\n");
    out.push_str("# HELP rustprobe_node_temperature_celsius Current hardware temperature in Celsius.\n# TYPE rustprobe_node_temperature_celsius gauge\n");
    out.push_str("# HELP rustprobe_node_oom_kills_total Cumulative kernel/cgroup OOM kills since boot.\n# TYPE rustprobe_node_oom_kills_total counter\n");
    out.push_str("# HELP rustprobe_node_sla_30d_percent Rolling 30-day availability percentage.\n# TYPE rustprobe_node_sla_30d_percent gauge\n");
    out.push_str("# HELP rustprobe_node_service_up Watched service/process/port status (1 = healthy, 0 = down).\n# TYPE rustprobe_node_service_up gauge\n");
    out.push_str("# HELP rustprobe_domain_watch_up Watched HTTPS/TLS endpoint health (1 = healthy, 0 = degraded).\n# TYPE rustprobe_domain_watch_up gauge\n");
    out.push_str("# HELP rustprobe_domain_cert_days_remaining Remaining TLS certificate validity in days.\n# TYPE rustprobe_domain_cert_days_remaining gauge\n");

    let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
    let none = Traffic::default();

    for n in &nodes {
        let cc = if n.country_pin.is_empty() { &n.country } else { &n.country_pin };
        let labels = format!(
            "id=\"{}\",name=\"{}\",group=\"{}\",country=\"{}\"",
            n.id,
            prom_escape(&n.name),
            prom_escape(&n.group),
            prom_escape(cc),
        );
        let agent = agents.get(&n.id);
        let online = usize::from(agent.is_some());
        out.push_str(&format!("rustprobe_node_online{{{labels}}} {online}\n"));

        let tr = traffic.get(&n.id).unwrap_or(&none);
        out.push_str(&format!(
            "rustprobe_node_traffic_month_used_bytes{{{labels}}} {}\n",
            tr.month_used(&n.traffic_mode)
        ));
        out.push_str(&format!("rustprobe_node_traffic_limit_bytes{{{labels}}} {}\n", n.traffic_limit));

        let mem_total = agent
            .and_then(|a| a.metrics.as_ref()?.figure("mem_total")?.as_i64())
            .unwrap_or(n.mem_total);
        let disk_total = agent
            .and_then(|a| a.metrics.as_ref()?.figure("disk_total")?.as_i64())
            .unwrap_or(n.disk_total);
        out.push_str(&format!("rustprobe_node_memory_total_bytes{{{labels}}} {mem_total}\n"));
        out.push_str(&format!("rustprobe_node_disk_total_bytes{{{labels}}} {disk_total}\n"));

        if let Some((Some(pct), _)) = sla.get(&n.id) {
            out.push_str(&format!("rustprobe_node_sla_30d_percent{{{labels}}} {pct:.2}\n"));
        }

        if let Some(report) = agent.and_then(|a| a.metrics.as_ref()) {
            if let Some(v) = report.figure("cpu").and_then(serde_json::Number::as_f64) {
                if v.is_finite() {
                    out.push_str(&format!("rustprobe_node_cpu_percent{{{labels}}} {v}\n"));
                }
            }
            if let Some(v) = report.figure("mem_used").and_then(serde_json::Number::as_i64) {
                out.push_str(&format!("rustprobe_node_memory_used_bytes{{{labels}}} {v}\n"));
            }
            if let Some(v) = report.figure("disk_used").and_then(serde_json::Number::as_i64) {
                out.push_str(&format!("rustprobe_node_disk_used_bytes{{{labels}}} {v}\n"));
            }
            if let Some(v) = report.figure("net_rx").and_then(serde_json::Number::as_i64) {
                out.push_str(&format!("rustprobe_node_network_rx_bytes_per_sec{{{labels}}} {v}\n"));
            }
            if let Some(v) = report.figure("net_tx").and_then(serde_json::Number::as_i64) {
                out.push_str(&format!("rustprobe_node_network_tx_bytes_per_sec{{{labels}}} {v}\n"));
            }
            if let Some(v) = report.figure("temp").and_then(serde_json::Number::as_f64) {
                if v.is_finite() {
                    out.push_str(&format!("rustprobe_node_temperature_celsius{{{labels}}} {v}\n"));
                }
            }
            if let Some(v) = report.figure("oom_kills").and_then(serde_json::Number::as_u64) {
                out.push_str(&format!("rustprobe_node_oom_kills_total{{{labels}}} {v}\n"));
            }
            if let Some(services) = report.services() {
                for svc in services {
                    out.push_str(&format!(
                        "rustprobe_node_service_up{{{labels},service=\"{}\",kind=\"{}\"}} {}\n",
                        prom_escape(&svc.name),
                        prom_escape(&svc.kind),
                        usize::from(svc.ok),
                    ));
                }
            }
        }
    }
    drop(agents);

    if let Ok(watches) = app.db.domain_watches() {
        for w in watches {
            let w_labels = format!(
                "name=\"{}\",domain=\"{}\",port=\"{}\"",
                prom_escape(&w.name),
                prom_escape(&w.domain),
                w.port,
            );
            let ok = usize::from(
                w.chain_ok.unwrap_or(true)
                    && w.dns_ok.unwrap_or(true)
                    && w.last_error.is_empty()
                    && w.cert_days.is_none_or(|d| d > 0),
            );
            out.push_str(&format!("rustprobe_domain_watch_up{{{w_labels}}} {ok}\n"));
            if let Some(days) = w.cert_days {
                out.push_str(&format!("rustprobe_domain_cert_days_remaining{{{w_labels}}} {days}\n"));
            }
        }
    }

    (
        [
            (header::CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        out,
    )
        .into_response()
}

/// `GET /api/v1/fleet`: read-only JSON fleet overview (`read` scope or Admin).
pub async fn fleet_overview(State(app): State<Shared>, headers: HeaderMap) -> Response {
    if !authorized_for_scope(&app, &headers, "read") {
        return cors_public(answer(
            StatusCode::UNAUTHORIZED,
            "需要有效的 API Key (read) 或管理员登录",
        ));
    }
    let nodes = match app.db.nodes() {
        Ok(n) => n,
        Err(e) => return cors_public(fail(e)),
    };
    let traffic = app.db.all_traffic();
    let now = Utc::now();
    let now_ts = now.timestamp();
    let hub = app.db.hub_zone();
    let sla = sla_for_nodes(&app, now, &hub);
    let incidents = app.db.public_incidents(None, now_ts).unwrap_or_default();

    let (views_json, online_count, fleet_sla_30d) = {
        let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
        let none = Traffic::default();
        let mut list = Vec::with_capacity(nodes.len());
        let mut online = 0usize;
        let mut sla_sum = 0.0f64;
        let mut sla_cnt = 0usize;
        for n in &nodes {
            let cur = agents.get(&n.id);
            if cur.is_some() {
                online += 1;
            }
            let node_sla = sla.get(&n.id).copied().unwrap_or((None, None));
            if let Some(pct) = node_sla.0 {
                sla_sum += pct;
                sla_cnt += 1;
            }
            let view = node_view(
                n,
                cur,
                traffic.get(&n.id).unwrap_or(&none),
                node_sla,
                false,
                now,
                &hub,
                None,
            );
            if let Ok(val) = serde_json::to_value(&view) {
                list.push(val);
            }
        }
        let fleet_sla = if sla_cnt > 0 {
            Some(((sla_sum * 100.0) / sla_cnt as f64).round() / 100.0)
        } else {
            None
        };
        (list, online, fleet_sla)
    };
    let total = nodes.len();
    cors_public((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "generated_at": now_ts,
            "summary": {
                "total": total,
                "online": online_count,
                "offline": total.saturating_sub(online_count),
                "fleet_sla_30d": fleet_sla_30d,
            },
            "nodes": views_json,
            "incidents": incidents,
        })),
    ))
}

/// The widget needs only counts and four display rows. Its keys do not grant
/// access to the fleet payload or Prometheus metrics.
pub async fn widget_overview(State(app): State<Shared>, headers: HeaderMap) -> Response {
    if !authorized_for_scope(&app, &headers, "widget") {
        return answer(StatusCode::UNAUTHORIZED, "需要有效的 widget API Key 或管理员登录");
    }
    let nodes = match app.db.nodes() {
        Ok(nodes) => nodes,
        Err(e) => return fail(e),
    };
    let agents = app.agents.read().unwrap_or_else(|e| e.into_inner());
    let online = nodes.iter().filter(|node| agents.contains_key(&node.id)).count();
    let rows: Vec<_> = nodes.iter().take(4).map(|node| {
        let live = agents.get(&node.id);
        let cpu = live.and_then(|a| a.metrics.as_ref()?.figure("cpu"));
        json!({ "name": node.name, "online": live.is_some(), "metrics": { "cpu": cpu } })
    }).collect();
    let site_name = app
        .db
        .get("site_name")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "RustProbe".into());
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "site_name": site_name,
            "summary": { "total": nodes.len(), "online": online, "offline": nodes.len() - online },
            "nodes": rows,
        })),
    ).into_response()
}

// ---- Zero-Trust Ed25519 Signed Remote Ops (`ops_exec` / `ops_result`) ----

#[derive(Deserialize)]
pub struct OpsRequest {
    payload_b64: String,
    sig_b64: String,
    pubkey_b64: String,
}

#[derive(Deserialize, Clone)]
pub struct BatchOpsItem {
    node_id: i64,
    payload_b64: String,
    sig_b64: String,
    pubkey_b64: String,
}

#[derive(Deserialize)]
pub struct BatchOpsRequest {
    #[serde(default)]
    items: Vec<BatchOpsItem>,
    #[serde(default)]
    node_ids: Vec<i64>,
    #[serde(default)]
    payload_b64: String,
    #[serde(default)]
    sig_b64: String,
    #[serde(default)]
    pubkey_b64: String,
}

#[derive(Deserialize)]
struct SignedOpsPayload {
    v: u8,
    req_id: String,
    node: String,
    deployment: String,
    action: String,
    #[serde(default)]
    target: String,
    exp: i64,
}

struct VerifiedOpsCall {
    req_id: String,
    action: String,
    identity: agent_ws::OpsIdentity,
    payload_b64: String,
    sig_b64: String,
    pubkey_b64: String,
}

fn verify_ops_envelope(app: &App, req: &OpsRequest) -> Result<VerifiedOpsCall, (StatusCode, String)> {
    use base64::Engine;
    use ring::signature::{UnparsedPublicKey, ED25519};

    let Some(pubkey_bytes) = decode_pubkey_32(&req.pubkey_b64) else {
        return Err((StatusCode::BAD_REQUEST, "管理员公钥格式不合法（需 32 字节 Ed25519 公钥）".into()));
    };
    if let Some(pinned_str) = app.db.get("ops_pubkey").filter(|s| !s.trim().is_empty()) {
        let Some(pinned_bytes) = decode_pubkey_32(&pinned_str) else {
            return Err((StatusCode::INTERNAL_SERVER_ERROR, "面板保存的运维公钥配置损坏，请重新保存".into()));
        };
        if !crate::auth::constant_eq(&pubkey_bytes, &pinned_bytes) {
            return Err((StatusCode::FORBIDDEN, "签名公钥与面板绑定的管理员公钥不匹配".into()));
        }
    }
    let payload_trimmed = req.payload_b64.trim();
    if payload_trimmed.len() > 4096 {
        return Err((StatusCode::BAD_REQUEST, "签名指令负载过大".into()));
    }
    let Some(payload_bytes) = decode_b64_any(payload_trimmed) else {
        return Err((StatusCode::BAD_REQUEST, "指令负载 Base64 编码不合法".into()));
    };
    let Some(sig_bytes) = decode_sig_64(&req.sig_b64) else {
        return Err((StatusCode::BAD_REQUEST, "Ed25519 签名格式不合法（需 64 字节）".into()));
    };
    if UnparsedPublicKey::new(&ED25519, pubkey_bytes)
        .verify(&payload_bytes, &sig_bytes)
        .is_err()
    {
        return Err((StatusCode::BAD_REQUEST, "Ed25519 指令签名校验失败".into()));
    }
    let Ok(parsed) = serde_json::from_slice::<SignedOpsPayload>(&payload_bytes) else {
        return Err((StatusCode::BAD_REQUEST, "指令负载 JSON 字段不完整".into()));
    };
    if parsed.v != 2 {
        return Err((StatusCode::BAD_REQUEST, "不支持的指令协议版本".into()));
    }
    let req_id = parsed.req_id;
    if req_id.is_empty() || req_id.len() > 64
        || !req_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') {
        return Err((StatusCode::BAD_REQUEST, "指令 req_id 不合法".into()));
    }
    if !matches!(parsed.action.as_str(), "inspect_top" | "restart_unit" | "upgrade_agent") {
        return Err((StatusCode::BAD_REQUEST, "不支持的受控运维动作（仅允许白名单动作）".into()));
    }
    if parsed.target.len() > 128 || parsed.target.chars().any(char::is_control) {
        return Err((StatusCode::BAD_REQUEST, "运维目标参数不合法".into()));
    }
    let now = Utc::now().timestamp();
    if parsed.exp < now.saturating_sub(86_400) || parsed.exp > now + 300 {
        return Err((StatusCode::BAD_REQUEST, "签名指令已过期或有效期超过上限（最长 300 秒）".into()));
    }
    let pubkey_norm = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(pubkey_bytes);
    let sig_norm = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sig_bytes);
    Ok(VerifiedOpsCall {
        req_id,
        action: parsed.action,
        identity: agent_ws::OpsIdentity { node: parsed.node, deployment: parsed.deployment },
        payload_b64: payload_trimmed.to_owned(),
        sig_b64: sig_norm,
        pubkey_b64: pubkey_norm,
    })
}

async fn dispatch_ops_to_node(app: Shared, node_id: i64, call: VerifiedOpsCall) -> agent_ws::OpsReply {
    let make_reply = |status: &str, error: &str| agent_ws::OpsReply {
        req_id: call.req_id.clone(),
        ok: false,
        error: error.into(),
        status: status.into(),
        data: Value::Null,
    };
    let session = app.agents.read().unwrap_or_else(|e| e.into_inner())
        .get(&node_id).and_then(|agent| {
            (agent.ops_identity.as_ref() == Some(&call.identity)).then_some(agent.session)
        });
    let Some(session) = session else {
        return make_reply("not_dispatched", "节点离线、未启用签名运维或指令签给了其他节点");
    };
    let key = (node_id, session, call.req_id.clone());
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut waiters = crate::db::lock(&app.ops_waiters);
        if waiters.contains_key(&key) {
            return make_reply("unknown", "相同指令正在等待响应。请稍后重查原请求");
        }
        if waiters.len() >= 512 {
            return make_reply("not_dispatched", "并发远程运维指令过多，请稍后再试");
        }
        waiters.insert(key.clone(), tx);
    }
    if !agent_ws::send_ops_exec(&app, node_id, session, &call.payload_b64, &call.sig_b64, &call.pubkey_b64) {
        crate::db::lock(&app.ops_waiters).remove(&key);
        return make_reply("not_dispatched", "节点通道繁忙或已断开");
    }
    let wait_secs = if call.action == "upgrade_agent" { 60 } else { 15 };
    match tokio::time::timeout(std::time::Duration::from_secs(wait_secs), rx).await {
        Ok(Ok(reply)) => reply,
        Ok(Err(_)) => make_reply("unknown", "节点已断开。请保留原签名并重查执行结果"),
        Err(_) => {
            crate::db::lock(&app.ops_waiters).remove(&key);
            make_reply("unknown", "等待结果超时。请保留原签名并重查执行结果")
        }
    }
}

/// `POST /api/nodes/{id}/ops`: dispatches a browser-signed Ed25519 command to one node.
pub async fn ops_identity(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    let identity = app.agents.read().unwrap_or_else(|e| e.into_inner())
        .get(&id).and_then(|agent| agent.ops_identity.clone());
    match identity {
        Some(identity) => Json(identity).into_response(),
        None => answer(StatusCode::CONFLICT, "节点离线或未启用签名运维"),
    }
}

pub async fn exec_node_ops(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: Result<Json<OpsRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(req)) = body else { return bad("远程运维请求格式不对") };
    match app.db.node(id) {
        Ok(Some(_)) => {}
        Ok(None) => return no_such_node(),
        Err(e) => return fail(e),
    }
    let call = match verify_ops_envelope(&app, &req) {
        Ok(c) => c,
        Err((status, msg)) => {
            return json_answer(status, json!({ "ok": false, "error": msg, "data": Value::Null }));
        }
    };
    // Dispatch through a task so a disconnected browser cannot leave a waiter behind.
    let Ok(reply) = tokio::spawn(dispatch_ops_to_node(app, id, call)).await else {
        return fail(anyhow::anyhow!("remote operation task stopped"));
    };
    Json(json!({
        "req_id": reply.req_id,
        "ok": reply.ok,
        "error": reply.error,
        "status": reply.status,
        "data": reply.data,
    }))
    .into_response()
}

/// `POST /api/nodes/ops-batch`: dispatches browser-signed Ed25519 commands concurrently across nodes.
pub async fn exec_batch_ops(
    _: Admin,
    State(app): State<Shared>,
    body: Result<Json<BatchOpsRequest>, JsonRejection>,
) -> Response {
    let Ok(Json(req)) = body else { return bad("批量远程运维请求格式不对") };
    let items: Vec<BatchOpsItem> = if !req.items.is_empty() {
        req.items
    } else {
        req.node_ids
            .into_iter()
            .map(|node_id| BatchOpsItem {
                node_id,
                payload_b64: req.payload_b64.clone(),
                sig_b64: req.sig_b64.clone(),
                pubkey_b64: req.pubkey_b64.clone(),
            })
            .collect()
    };
    if items.is_empty() || items.len() > 64 {
        return bad("批量运维单次请选择 1 到 64 个节点");
    }

    let mut tasks = Vec::with_capacity(items.len());
    for item in items {
        let hub = app.clone();
        tasks.push(tokio::spawn(async move {
            let single = OpsRequest {
                payload_b64: item.payload_b64,
                sig_b64: item.sig_b64,
                pubkey_b64: item.pubkey_b64,
            };
            match verify_ops_envelope(&hub, &single) {
                Ok(call) => {
                    let reply = dispatch_ops_to_node(hub, item.node_id, call).await;
                    json!({
                        "node_id": item.node_id,
                        "req_id": reply.req_id,
                        "ok": reply.ok,
                        "error": reply.error,
                        "status": reply.status,
                        "data": reply.data,
                    })
                }
                Err((_, msg)) => json!({
                    "node_id": item.node_id,
                    "ok": false,
                    "error": msg,
                    "data": Value::Null,
                }),
            }
        }));
    }

    let mut results = Vec::with_capacity(tasks.len());
    for handle in tasks {
        match handle.await {
            Ok(val) => results.push(val),
            Err(_) => results.push(json!({
                "ok": false,
                "error": "任务执行异常终止",
                "data": Value::Null,
            })),
        }
    }
    Json(json!({ "results": results })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    // Sessions remain hashed; only node tokens are stored in the clear.
    use crate::auth::sha256;
    use crate::db::{Db, Span};
    use chrono::Local;

    /// Every visible node as a `Value`, for assertions on single fields.
    fn visible_nodes(app: &App, full: bool) -> Result<Vec<Value>, anyhow::Error> {
        with_visible_nodes(app, full, |views| {
            views.iter().map(|v| serde_json::to_value(v).unwrap()).collect()
        })
    }

    /// What a browser on `https://monitor.example.com` sends with a panel write.
    fn panel_headers() -> HeaderMap {
        HeaderMap::from_iter([
            (header::ORIGIN, "https://monitor.example.com".parse().unwrap()),
            (header::HeaderName::from_static("sec-fetch-site"), "same-origin".parse().unwrap()),
        ])
    }

    /// A sibling subdomain is the same site, so `SameSite=Lax` lets its bodiless
    /// POST carry the session; only `Sec-Fetch-Site` tells it from the panel.
    #[test]
    fn a_write_from_another_origin_is_refused() {
        let from = |site: &str| {
            HeaderMap::from_iter([(header::HeaderName::from_static("sec-fetch-site"), site.parse().unwrap())])
        };
        for site in ["same-site", "cross-site", "none"] {
            assert!(cross_site_write(&Method::POST, &from(site)), "{site}");
            assert!(cross_site_write(&Method::DELETE, &from(site)), "{site}");
        }
        assert!(!cross_site_write(&Method::POST, &from("same-origin")));
        assert!(!cross_site_write(&Method::POST, &HeaderMap::new()), "not a browser, or one too old to say");
        assert!(
            !cross_site_write(&Method::GET, &from("cross-site")),
            "reads are answered to the page that cannot read them"
        );
        // A WebSocket handshake is a GET that the page can read.
        assert!(from_other_origin(&from("same-site")));
        assert!(!from_other_origin(&from("same-origin")));
        assert!(!from_other_origin(&HeaderMap::new()));
    }

    #[test]
    fn origin_host_comparison_keeps_non_default_ports_distinct() {
        assert!(!origin_matches_host("https://monitor.example.com:8443", "monitor.example.com"));
        assert!(!origin_matches_host("https://monitor.example.com:8443", "monitor.example.com:443"));
        assert!(origin_matches_host("https://monitor.example.com:443", "monitor.example.com"));
        assert!(origin_matches_host("https://monitor.example.com", "monitor.example.com:443"));
        assert!(origin_matches_host("http://monitor.example.com:80", "monitor.example.com"));
    }

    fn app() -> App {
        App::for_test(Db::open(":memory:").unwrap())
    }

    fn peer() -> ConnectInfo<std::net::SocketAddr> {
        ConnectInfo("198.51.100.7:40000".parse().unwrap())
    }

    #[tokio::test]
    async fn public_status_subscriptions_are_deduplicated_and_rate_limited_per_client() {
        let app = std::sync::Arc::new(app());
        for slug in ["public", "other"] {
            app.db
                .create_status_page(&db::StatusPageInput {
                    slug: slug.into(),
                    title: slug.into(),
                    ..Default::default()
                })
                .unwrap();
        }
        let peer_for = |last_octet| {
            ConnectInfo(std::net::SocketAddr::from(([198, 51, 100, last_octet], 40000)))
        };
        let call = |peer: ConnectInfo<std::net::SocketAddr>, target: String| {
            subscribe_status_page(
                State(app.clone()),
                peer,
                HeaderMap::new(),
                Path("public".into()),
                Ok(Json(StatusSubscribeBody { kind: "webhook".into(), target })),
            )
        };

        let duplicate = "https://hooks.example.com/incidents".to_owned();
        let first = call(peer_for(201), duplicate.clone()).await;
        assert_eq!(first.status(), StatusCode::OK);
        let first_body = axum::body::to_bytes(first.into_body(), usize::MAX).await.unwrap();
        let first_id = serde_json::from_slice::<Value>(&first_body).unwrap()["id"].clone();
        let repeated = call(peer_for(201), duplicate).await;
        assert_eq!(repeated.status(), StatusCode::OK);
        let repeated_body = axum::body::to_bytes(repeated.into_body(), usize::MAX).await.unwrap();
        let repeated_id = serde_json::from_slice::<Value>(&repeated_body).unwrap()["id"].clone();
        assert_eq!(first_id, repeated_id, "repeating a target returns its existing subscription");

        for index in 0..3 {
            let response = call(peer_for(201), format!("https://hooks.example.com/incidents/{index}")).await;
            assert_eq!(response.status(), StatusCode::OK);
        }
        let limited = call(peer_for(201), "https://hooks.example.com/incidents/new".into()).await;
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(limited.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        let across_pages = subscribe_status_page(
            State(app.clone()),
            peer_for(201),
            HeaderMap::new(),
            Path("other".into()),
            Ok(Json(StatusSubscribeBody {
                kind: "webhook".into(),
                target: "https://hooks.example.com/across-pages".into(),
            })),
        )
        .await;
        assert_eq!(across_pages.status(), StatusCode::TOO_MANY_REQUESTS);

        let other_client = call(peer_for(202), "https://hooks.example.com/other-client".into()).await;
        assert_eq!(other_client.status(), StatusCode::OK, "another client has its own attempt window");
        assert_eq!(app.db.status_subscribers(Some("public")).unwrap().len(), 5);
    }

    /// Taken by every test that calls `metrics`. `HISTORY_GATE` is process-wide,
    /// and a test holding all of its permits would refuse a parallel one with a
    /// 503. Tokio's mutex, since the guard is held across awaits.
    static HISTORY_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// A lookup nobody can refresh must not hide an update all day, and a panel
    /// left open on a screen must not ask GitHub on every load.
    #[test]
    fn a_release_lookup_is_held_for_six_hours_and_a_failed_one_for_ten_minutes() {
        let now = Utc::now().timestamp();
        let read = |read_at, hub: &str, agent: &str| crate::Releases {
            read_at,
            hub: hub.into(),
            agent: agent.into(),
        };
        assert!(!fresh_enough(&crate::Releases::default(), now), "nothing has been read yet");
        assert!(fresh_enough(&read(now - 5 * 3600, "1.2.0", "1.1.0"), now));
        assert!(!fresh_enough(&read(now - 7 * 3600, "1.2.0", "1.1.0"), now));
        assert!(fresh_enough(&read(now - 300, "", ""), now), "a failure is held briefly");
        assert!(!fresh_enough(&read(now - 1200, "1.2.0", ""), now), "half an answer is a failure");
        assert!(
            !fresh_enough(&read(now + 3600, "1.2.0", "1.1.0"), now),
            "read before the clock was set back"
        );
    }

    fn app_with_site(site: &str) -> App {
        let mut state = app();
        state.site = site.into();
        state
    }

    #[tokio::test]
    async fn provisioning_follows_the_browsers_own_origin() {
        let app = std::sync::Arc::new(app_with_site("https://monitor.example.com"));
        let good = panel_headers();
        assert!(provisioning_allowed(&app, &good).is_ok());

        // The four shapes a reverse proxy puts in Host and X-Forwarded-Proto
        // while the browser is on https: no X-Forwarded-Proto at all, the proxy's
        // own upstream address as Host, a plaintext hop behind a TLS edge, and a
        // port dropped by `$host`. Reading them instead of the origin refuses
        // each one.
        let mut proxied = good.clone();
        proxied.insert(header::HOST, "127.0.0.1:28080".parse().unwrap());
        proxied.insert("x-forwarded-proto", "http".parse().unwrap());
        assert!(provisioning_allowed(&app, &proxied).is_ok());

        for origin in [
            "http://monitor.example.com",
            "https://198.51.100.1",
            "null",
            // A registered name resolving wherever its owner points it, which is
            // not the loopback entry below however it is spelled.
            "http://127.0.0.1.example.com",
        ] {
            let mut headers = good.clone();
            headers.insert(header::ORIGIN, origin.parse().unwrap());
            assert_eq!(provisioning_allowed(&app, &headers), Err(PROVISIONING_DENIED), "{origin}");
        }

        // A panel opened over a tunnel reads as loopback. It names no address a
        // node could reach, so it provisions alongside --site and not without it.
        for origin in ["http://127.0.0.1:9911", "http://localhost:9911", "http://[::1]:9911"] {
            let mut headers = good.clone();
            headers.insert(header::ORIGIN, origin.parse().unwrap());
            assert!(provisioning_allowed(&app, &headers).is_ok(), "{origin}");
            assert!(provisioning_allowed(&app_with_site(""), &headers).is_err(), "{origin} without --site");
        }
        // No origin at all: every caller that is not a browser, and a browser
        // behind a proxy that clears the header, which the message names.
        let mut headers = good.clone();
        headers.remove(header::ORIGIN);
        assert_eq!(provisioning_allowed(&app, &headers), Err(ORIGIN_MISSING));

        // Both panel paths refuse, and neither leaves anything behind.
        headers = good.clone();
        headers.insert(header::ORIGIN, "http://monitor.example.com".parse().unwrap());
        let node = serde_json::from_value(json!({"name":"blocked"})).unwrap();
        assert_eq!(
            create_node(Admin, State(app.clone()), headers.clone(), Ok(Json(node))).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(open_register(Admin, State(app.clone()), headers).await.status(), StatusCode::FORBIDDEN);
        assert!(app.db.nodes().unwrap().is_empty());
        assert!(app.db.get("register_key").is_none());

        // --site takes the origin's place in the command, so one that is not an
        // https domain refuses every entry.
        for site in [
            "http://monitor.example.com",
            "https://198.51.100.1",
            "https://user@monitor.example.com",
            "https://monitor.example.com/path",
            "https://localhost",
            "https://hub.localhost",
        ] {
            assert!(https_domain(site).is_none());
            assert_eq!(provisioning_allowed(&app_with_site(site), &good), Err(PROVISIONING_DENIED), "{site}");
        }
    }

    /// Whatever this accepts is pushed to every assigned agent and passed directly
    /// to `lookup_host`. Forms it cannot resolve return -1 indefinitely, which the
    /// chart draws as a probe losing every packet, so the check must match what
    /// the error message claims.
    #[test]
    fn a_probe_target_must_be_something_the_agent_can_resolve() {
        // Each of these causes `lookup_host` to return an error, verified against
        // it: a bare IPv6 address is all colons, and the other two omit the half
        // the message requires.
        for bad in
            ["2606:4700:4700::1111", ":443", "example.com:", "1.1.1.1", "1.1.1.1:0", "[::1]:x", "[::1]"]
        {
            assert!(!valid_target(bad), "{bad}");
        }
        for good in ["1.1.1.1:443", "[2606:4700:4700::1111]:443", "example.com:80", "[::1]:1"] {
            assert!(valid_target(good), "{good}");
        }
    }

    /// The check above is meaningful only if it runs on the stored string: what
    /// reaches the agent is the stored value, and `lookup_host` rejects
    /// `"1.1.1.1:443 "` outright -- the permanent -1 `valid_target` exists to
    /// prevent, reachable through a check that passed.
    #[tokio::test]
    async fn a_probe_target_is_stored_as_the_string_that_was_checked() {
        let app = std::sync::Arc::new(app());
        let save = |name: &str, target: &str| {
            let task = PingTask {
                id: 0,
                name: name.to_owned(),
                target: target.to_owned(),
                interval: 60,
                nodes: vec![],
                ..Default::default()
            };
            save_ping_task(Admin, State(app.clone()), Json(task))
        };
        assert_eq!(save(" 探测 ", "1.1.1.1:443 ").await.status(), StatusCode::OK);
        let stored = &app.db.ping_tasks().unwrap()[0];
        assert_eq!(stored.target, "1.1.1.1:443", "the agent gets this string, not the one that was checked");
        assert_eq!(stored.name, "探测", "and it labels an anonymous chart");
        // Trimming must not turn a blank entry into a saved row.
        assert_eq!(save("   ", "   ").await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(save("   ", "1.1.1.1:443").await.status(), StatusCode::BAD_REQUEST, "a name is required");
        assert_eq!(app.db.ping_tasks().unwrap().len(), 1);
    }

    /// A target reaches the agent inside a frame it refuses past 64 KiB, so it
    /// has a ceiling; a name of exactly `MAX_NAME` characters is still taken.
    #[tokio::test]
    async fn a_probe_name_and_target_have_a_ceiling() {
        let app = std::sync::Arc::new(app());
        let save = |name: String, target: String| {
            let task = PingTask { id: 0, name, target, interval: 60, nodes: vec![], ..Default::default() };
            save_ping_task(Admin, State(app.clone()), Json(task))
        };
        let host = |len: usize| format!("{}:65535", "a".repeat(len - ":65535".len()));
        assert_eq!(save("探".repeat(MAX_NAME), "1.1.1.1:443".into()).await.status(), StatusCode::OK);
        assert_eq!(
            save("p".into(), "a\u{85}b:80".into()).await.status(),
            StatusCode::BAD_REQUEST,
            "control character"
        );
        assert_eq!(save("p".into(), host(MAX_TARGET)).await.status(), StatusCode::OK);
        assert_eq!(save("p".into(), host(MAX_TARGET + 1)).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.ping_tasks().unwrap().len(), 2);
    }

    /// The same rule as `retention_days`, applied to the other value this hub
    /// clamps downstream: an out-of-range value must fail, or it silently becomes
    /// a different one. Below the floor that value is 5 seconds, the fastest probe
    /// available, and the panel reaches 0 simply by clearing its interval field,
    /// since `Number("")` is 0.
    #[tokio::test]
    async fn a_probe_interval_out_of_range_is_refused_rather_than_clamped() {
        let app = std::sync::Arc::new(app());
        let save = |interval| {
            let task = PingTask {
                id: 0,
                name: "probe".into(),
                target: "1.1.1.1:443".into(),
                interval,
                nodes: vec![],
                ..Default::default()
            };
            save_ping_task(Admin, State(app.clone()), Json(task))
        };
        for refused in [0, -1, 4, 3_601, i64::MAX] {
            assert_eq!(save(refused).await.status(), StatusCode::BAD_REQUEST, "{refused}");
        }
        let long = PingTask {
            name: "名".repeat(MAX_NAME + 1),
            target: "1.1.1.1:443".into(),
            interval: 60,
            ..Default::default()
        };
        assert_eq!(
            save_ping_task(Admin, State(app.clone()), Json(long)).await.status(),
            StatusCode::BAD_REQUEST
        );
        assert!(app.db.ping_tasks().unwrap().is_empty(), "a refused interval must not store a probe");

        // Both ends of the range still save, storing exactly what was sent.
        for ok in [5, 60, 3_600] {
            assert_eq!(save(ok).await.status(), StatusCode::OK, "{ok}");
        }
        let stored: Vec<i64> = app.db.ping_tasks().unwrap().iter().map(|t| t.interval).collect();
        assert_eq!(stored, vec![5, 60, 3_600]);
    }

    /// The update and install paths follow a manifest's `url` or a pasted address
    /// to build a download address, so what counts as a GitHub repository
    /// constitutes the entire trust boundary: whatever this accepts, the hub will
    /// fetch.
    #[test]
    fn only_a_github_repository_url_can_name_a_release_to_download() {
        assert_eq!(
            github_repo("https://github.com/monitor-probe/monitor"),
            Some(("monitor-probe", "monitor"))
        );
        // A link to the repository, in whatever form the author wrote it or the
        // address bar showed it.
        assert_eq!(github_repo("https://github.com/a/b.git"), Some(("a", "b")));
        assert_eq!(github_repo("https://github.com/a/b/tree/main"), Some(("a", "b")));
        assert_eq!(github_repo("https://github.com/a/b/"), Some(("a", "b")));
        assert_eq!(github_repo("https://github.com/a/b?tab=readme-ov-file"), Some(("a", "b")));
        assert_eq!(github_repo("https://github.com/a/b#readme"), Some(("a", "b")));

        for hostile in [
            "",
            // Not github.com, however much of it appears in the string.
            "http://github.com/a/b",
            "https://github.com.evil.test/a/b",
            "https://github.com@evil.test/a/b",
            "https://evil.test/https://github.com/a/b",
            // On github.com, but naming no repository to fetch from.
            "https://github.com/a",
            "https://github.com//b",
            "https://github.com/../../etc/passwd",
            "https://github.com/a/..",
            // Anything that could open a segment of its own in the URL built from
            // it, whether encoded, queried or fragmented.
            "https://github.com/a/b%2f..%2fc",
            "https://github.com/a?x=/b",
            "https://github.com/a#/b",
            "https://github.com/a b",
        ] {
            assert_eq!(github_repo(hostile), None, "{hostile} must not name a download");
        }

        // The release tag also lands in that URL, arriving from the API rather
        // than the manifest.
        assert!(path_segment("v0.1.15") && path_segment("2024.1"));
        assert!(!path_segment("release/1.0") && !path_segment("..") && !path_segment(""));
    }

    /// The entire chunked-upload protocol: an upload is only ever as long as what
    /// has landed, so a piece continues it, restarts it, or is refused.
    #[tokio::test]
    async fn a_chunk_continues_an_upload_only_where_the_last_one_ended() {
        let tmp = crate::TempDir::new("chunk");
        let path = tmp.0.join("upload");
        let path = path.to_str().unwrap();
        let piece = |offset, total| Chunk { offset, total };
        let body = |bytes: &'static [u8]| axum::body::Body::from(bytes);

        // Two pieces in order, with the length indicating where the next begins.
        assert_eq!(receive(path, &piece(0, 6), 1024, body(b"abc")).await.unwrap(), 3);
        assert_eq!(receive(path, &piece(3, 6), 1024, body(b"def")).await.unwrap(), 6);
        assert_eq!(std::fs::read(path).unwrap(), b"abcdef");

        // A gap, a rewind and an overshoot all produce the same refusal.
        assert!(receive(path, &piece(9, 12), 1024, body(b"xyz")).await.is_err());
        assert!(receive(path, &piece(3, 12), 1024, body(b"xyz")).await.is_err());
        assert!(receive(path, &piece(6, 7), 1024, body(b"toolong")).await.is_err());
        // None of them modified the file, so the upload can continue.
        assert_eq!(std::fs::metadata(path).unwrap().len(), 6);

        // The ceiling is checked against the declared total, before any bytes
        // arrive.
        assert!(receive(path, &piece(0, 4096), 1024, body(b"a")).await.is_err());
        assert!(receive(path, &piece(0, 0), 1024, body(b"")).await.is_err());

        // Starting over truncates whatever an interrupted attempt left behind.
        assert_eq!(receive(path, &piece(0, 2), 1024, body(b"hi")).await.unwrap(), 2);
        assert_eq!(std::fs::read(path).unwrap(), b"hi");
    }

    /// Both scratch names a restore uses sit beside the live database, and one left
    /// behind is what the next upload fails on: `receive` refuses a first chunk
    /// that does not align with an existing file.
    ///
    /// This does not cover the rename in `db_restore`, which changes which path is
    /// open during the copy and would require a second upload landing inside it.
    /// It covers the part that outlives the request, which is what a later edit
    /// could silently drop: once with the answer awaited, and once with the
    /// handler dropped right after the copy starts, as a client disconnecting or a
    /// proxy timing out does.
    #[tokio::test]
    async fn a_finished_restore_leaves_no_scratch_file_behind() {
        for dropped in [false, true] {
            let tmp = crate::TempDir::new("restore");
            let dir = tmp.0.clone();
            let live = dir.join("live.db").to_string_lossy().into_owned();
            let app = std::sync::Arc::new(App::for_test(Db::open(&live).unwrap()));
            node(&app, "kept", true);
            app.db.set("origin_cdn_only", "on").unwrap();
            // In the backup, and so restored with it unless the restore drops it.
            app.db.create_session(&sha256("backed-up"), Utc::now().timestamp() + 3_600).unwrap();

            // What a restore actually receives: a backup of a hub database.
            let copy = format!("{live}.copy");
            app.db.backup_into(&copy).unwrap();
            let bytes = std::fs::read(&copy).unwrap();
            std::fs::remove_file(&copy).unwrap();
            // Not in the backup: it stays until the last chunk has arrived.
            node(&app, "added", true);

            app.db.create_session(&sha256(&"a".repeat(64)), Utc::now().timestamp() + 3_600).unwrap();
            // In two chunks, as the panel sends any backup larger than one.
            let (total, half) = (bytes.len() as u64, bytes.len() / 2);
            let chunk = |offset: u64, piece: &[u8]| {
                db_restore(
                    Admin,
                    State(app.clone()),
                    Query(ChunkRequest { upload_id: "1".repeat(32), chunk: Chunk { offset, total } }),
                    [(header::COOKIE, format!("monitor_session={}", "a".repeat(64)).parse().unwrap())].into_iter().collect(),
                    axum::body::Body::from(piece.to_vec()),
                )
            };
            chunk(0, &bytes[..half]).await;
            assert_eq!(app.db.nodes().unwrap().len(), 2, "restored on the last chunk alone");
            let last = chunk(half as u64, &bytes[half..]);
            if dropped {
                // Polled until the upload is moved aside, which is where the copy
                // is handed to its thread, and dropped before it can answer.
                let upload = format!("{live}.upload");
                let mut last = Box::pin(last);
                while std::path::Path::new(&upload).exists() {
                    let polled = tokio::time::timeout(std::time::Duration::ZERO, &mut last).await;
                    assert!(polled.is_err(), "answered before it could be dropped");
                    tokio::task::yield_now().await;
                }
                drop(last);
                for _ in 0..500 {
                    // `origin_cdn_only = "off"` runs after the backup copy and
                    // scratch-file removal finish, so waiting for both avoids a
                    // 1 ms race between session purge and post-restore cleanup.
                    if !app.db.session_valid(&sha256("backed-up"))
                        && app.db.get("origin_cdn_only").as_deref() == Some("off")
                    {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            } else {
                assert_eq!(last.await.status(), StatusCode::OK);
            }
            assert_eq!(app.db.nodes().unwrap().len(), 1, "the backup went in");
            assert!(
                !app.db.session_valid(&sha256("backed-up")),
                "a session from the backup does not come back"
            );
            assert_eq!(
                app.db.get("origin_cdn_only").as_deref(),
                Some("off"),
                "the premise is the operator's to restate"
            );

            // The database, its envelope keyring and its journal are the only files that may remain.
            let left: Vec<String> = std::fs::read_dir(&dir)
                .unwrap()
                .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
                .filter(|name| {
                    !matches!(name.as_str(), "live.db" | "live.db-wal" | "live.db-shm" | "live.db.key")
                })
                .collect();
            assert!(left.is_empty(), "left beside the database (dropped: {dropped}): {left:?}");
        }
    }

    /// A connected agent holding one report. The receiver is returned because
    /// dropping it closes the channel, which is the signal `reset_token` is tested
    /// for.
    fn connect(app: &App, id: i64, metrics: Value) -> tokio::sync::mpsc::Receiver<()> {
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        let mut agent = crate::agent_ws::Agent::new(7, tx);
        agent.metrics = (!metrics.is_null()).then(|| serde_json::from_value(metrics).unwrap());
        agent.last_seen = Utc::now().timestamp();
        app.agents.write().unwrap().insert(id, agent);
        rx
    }

    /// A probe assigned to `nodes`. The window query draws only a node's current
    /// assignments, so a fixture holding ping records requires one.
    fn task(app: &App, nodes: Vec<i64>) -> i64 {
        app.db
            .save_ping_task(&PingTask {
                id: 0,
                name: "probe".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes,
                ..Default::default()
            })
            .unwrap()
    }

    /// A report carrying every figure the frame shows, `iface` and `load`
    /// included, so that `metrics` is written in full; `cpu` is a fraction so
    /// that a float is written as well as integers.
    fn full_report() -> Value {
        let mut report = json!({
            "boot_id": "b",
            "iface": "eth0",
            "load": [0.1, 0.2, 0.3],
            "disks": [{"fs": "ext4", "mount": "/", "total": 100, "used": 50}],
            "containers": [{"cpu": 0.5, "image": "nginx:alpine", "mem": 1024, "name": "web", "state": "running", "status": "Up 1d"}],
            "gpus": [{"mem_total": 24000, "mem_used": 4000, "name": "RTX 4090", "power_w": 120.0, "temp": 55.0, "util": 25.0}],
            "routes": [{"carrier": "CT", "detail": "59.43.* Direct", "line": "CN2 GIA", "rtt_ms": 34}],
            "services": [{"detail": "active", "kind": "systemd", "name": "nginx", "ok": true, "target": "systemd:nginx"}],
            "smart": [{"device": "nvme0n1", "health": "ok", "model": "990 PRO", "power_hours": 100, "temp": 40.0, "wear_pct": 1}],
            "unlocks": [{"region": "SG", "service": "Netflix", "status": "ok"}],
            "pve": {"lxc_running": 1, "lxc_total": 1, "qemu_running": 0, "qemu_total": 0},
            "ups": {"status": "OL"},
            "zfs": [{"alloc": 50, "health": "ONLINE", "name": "tank", "size": 100}],
            "net_rx_total": 1,
            "net_tx_total": 1,
            "cpu": 12.5
        });
        for key in PUBLIC_METRICS.iter().filter(|k| {
            !agent_ws::INJECTED.contains(k)
                && ![
                    "load", "disks", "containers", "gpus", "routes", "services", "smart", "unlocks",
                    "pve", "ups", "zfs", "cpu",
                ]
                .contains(k)
        }) {
            report[key] = json!(1);
        }
        report
    }

    fn node(app: &App, name: &str, public: bool) -> i64 {
        app.db
            .create_node(
                &Node { name: name.into(), public, remark: "secret note".into(), ..Default::default() },
                &format!("token-of-{name}"),
            )
            .unwrap()
    }

    /// A chart request costs roughly the same whatever it spans. This path
    /// requires no session, so an unbounded window would be megabytes of JSON any
    /// caller could have the hub build.
    #[test]
    fn a_history_window_costs_the_same_however_wide_it_is() {
        let app = app();
        let id = node(&app, "n", true);
        let now = Utc::now().timestamp();
        // A month of history at the rate the hub writes it, folded as the hourly
        // pass would. Two probes, because the budget is per series and a
        // single-probe fixture would conceal that.
        const PROBES: i64 = 2;
        for _ in 0..PROBES {
            task(&app, vec![id]);
        }
        for i in 0..30 * 1440 {
            app.db.insert_metric(id, now - i * 60, &json!({"cpu": 1.0})).unwrap();
            for task in 1..=PROBES {
                app.db.insert_pings(id, &[(task, now - i * 60, 42)]).unwrap();
            }
        }
        app.db.roll_up(now, 365).unwrap();

        // Including windows that do not divide evenly, which are where a step
        // rounded the wrong way overruns, and both sides of the hourly tier.
        for hours in [1, 6, 13, 23, 24, 168, 169, 720, 8_760] {
            let span = span(hours, None, now);
            assert_eq!(span.hourly, hours > 168, "{hours}h");
            if span.hourly {
                assert_eq!(span.step % 3_600, 0, "{hours}h: an hourly row straddles two points");
            }
            let metrics = app.db.metrics(id, span).unwrap();
            let (ping, _) = app.db.ping_records(id, span).unwrap();
            // Against the budget itself rather than whatever the step produced:
            // derived from the step, this would only demonstrate that division
            // works. One bucket of slack, as the window rarely divides evenly.
            let cap = 1_441;
            assert!(metrics.len() <= cap, "{hours}h returned {} metric rows", metrics.len());
            assert!(
                ping.len() <= cap * PROBES as usize,
                "{hours}h returned {} ping rows for {PROBES} probes",
                ping.len()
            );
            // Thinned, but neither empty nor reaching outside the window.
            assert!(!metrics.is_empty() && !ping.is_empty(), "{hours}h returned nothing");
            assert!(
                metrics.iter().all(|m| m["ts"].as_i64().unwrap() >= span.since),
                "{hours}h reached back too far"
            );
            // Begun on a point boundary, so the first point is a whole one where
            // the history reaches past it: this node reported every minute.
            if hours < 720 {
                assert_eq!(metrics[0]["minutes"], span.step / 60, "{hours}h opened partway through a point");
            }
        }

        // A day returns every minute it holds: thinning exists only for what the
        // screen cannot draw.
        let step = |hours, points| span(hours, points, now).step;
        assert_eq!(step(24, Some(2_000)), 60, "a day of minutes fits under the ceiling");
        assert_eq!(step(6, Some(2_000)), 60, "and so does six hours");
        assert_eq!(step(720, None), 3_600, "a month is its hours");

        // A caller may request less than the budget, never more: the ceiling
        // belongs to the hub, since this path takes no credentials.
        assert!(step(24, Some(390)) > step(24, None));
        assert_eq!(step(24, Some(100_000)), step(24, None));
        assert_eq!(step(24, Some(0)), step(24, Some(60)));

        // Requesting one half leaves the other empty rather than sending it: on
        // the day window that half was two thirds of the response.
        let series = |q: &str| serde_urlencoded::from_str::<Window>(q).unwrap().series;
        assert_eq!(series("hours=24&series=ping").as_deref(), Some("ping"));
        assert!(series("hours=24").is_none(), "no series means both, which is what curl gets");
    }

    /// What a thinned bucket may return. Keeping one row and discarding the rest
    /// would integrate the seven-day chart to twice the traffic the minutes hold,
    /// and draw a probe losing half its packets as an unbroken line.
    #[test]
    fn a_thinned_bucket_answers_with_its_mean_and_says_what_it_lost() {
        let app = app();
        let id = node(&app, "n", true);
        // Anchored on a bucket boundary, one whole bucket in the past. Anchored on
        // `now`, the rows would straddle the boundary depending on the second the
        // suite runs at.
        let base = Utc::now().timestamp() / 120 * 120 - 120;
        // One bucket: a quiet minute and a busy one, then a probe that answered
        // once and timed out three times.
        // The quiet minute predates the peak column, whose default is 0.
        app.db.insert_metric(id, base + 10, &json!({"cpu": 0.0, "net_rx": 0, "net_tx": 3_000})).unwrap();
        app.db
            .insert_metric(
                id,
                base + 70,
                &json!({"cpu": 40.0, "net_rx": 1_000, "net_rx_max": 4_000, "net_tx": 1_000, "net_tx_max": 2_000}),
            )
            .unwrap();
        for _ in 0..3 {
            task(&app, vec![id]);
        }
        for (i, latency) in [30, -1, -1, -1].into_iter().enumerate() {
            app.db.insert_pings(id, &[(1, base + 10 + i as i64 * 20, latency)]).unwrap();
        }
        // A second probe that never answered, and a third that answered cleanly.
        app.db.insert_pings(id, &[(2, base + 10, -1)]).unwrap();
        app.db.insert_pings(id, &[(3, base + 10, 12)]).unwrap();

        let m = &app.db.metrics(id, Span::minutes(base, 120)).unwrap()[0];
        assert_eq!(m["cpu"], 20.0, "the bucket is its mean, not one row of it");
        assert_eq!(m["net_rx"], 500);
        assert_eq!(m["net_rx_max"], 4_000, "the bucket peaks where its busiest minute did");
        assert_eq!(m["net_tx_max"], 3_000, "a row without a peak counts as its own mean");
        assert_eq!(m["ts"], base, "stamped with the bucket, so every series shares a grid");

        // Keyed by task rather than index: the order is the panel's, which
        // `a_probe_chart_follows_the_panel_order` covers.
        let (rows, window_loss) = app.db.ping_records(id, Span::minutes(base, 120)).unwrap();
        let probe = |task: i64| {
            rows.iter().find(|r| r["task_id"] == task).unwrap_or_else(|| panic!("no probe {task}"))
        };
        assert_eq!(probe(1)["latency"], 30, "the median of what answered, not of the timeouts");
        assert_eq!(probe(1)["loss"], 75);
        assert_eq!(probe(2)["latency"], json!(null), "a bucket that was all timeout has no latency");
        assert_eq!(probe(2)["loss"], 100);
        // One answer, so there is nothing for a band to span.
        assert!(probe(1).get("band").is_none(), "{:?}", probe(1));
        // A clean bucket carries no loss key, which is why the percentage rounds
        // up: the key's absence denotes no loss, so no loss must be the only way
        // to produce it.
        assert!(probe(3).get("loss").is_none(), "{:?}", probe(3));
        // Each probe has one bucket here, so the window and bucket figures agree
        // -- precisely the fixture shape that concealed the difference between
        // them. The test below separates the two.
        assert_eq!(window_loss["2"], 100.0);
        assert!(window_loss.get("3").is_none(), "a probe that lost nothing is left out");

        // One timeout in a bucket too large for it to reach a whole percent:
        // truncating would report the same as a clean bucket.
        let wide = node(&app, "wide", true);
        let wide_probe = task(&app, vec![wide]);
        let wide_base = base / 180 * 180;
        for i in 0..180 {
            app.db.insert_pings(wide, &[(wide_probe, wide_base + i, if i == 0 { -1 } else { 20 })]).unwrap();
        }
        let (rows, _) = app.db.ping_records(wide, Span::minutes(wide_base, 180)).unwrap();
        assert_eq!(rows.len(), 1, "the fixture has to be one bucket for this to mean anything");
        let row = &rows[0];
        assert_eq!(row["loss"], 1, "a bucket that lost one of 180 has not lost none");

        // What the band conveys: the median reading and the two extremes the
        // bucket reached. Drawing 20 alone would render a 40 ms swing as a flat
        // point.
        let jitter = node(&app, "jitter", true);
        let jitter_probe = task(&app, vec![jitter]);
        for (i, latency) in [10, 20, 50, 20, 20].into_iter().enumerate() {
            app.db.insert_pings(jitter, &[(jitter_probe, wide_base + i as i64, latency)]).unwrap();
        }
        let row = &app.db.ping_records(jitter, Span::minutes(wide_base, 180)).unwrap().0[0];
        assert_eq!(row["latency"], 20, "the middle answer, not the mean of 24");
        assert_eq!(row["band"], json!([10, 50]));

        // An even count has no single middle value, so it is the mean of the two
        // straddling it. Every neighbouring pair differs, so selecting one rank
        // either way would yield 20 or 30 rather than 25.
        let even = node(&app, "even", true);
        let even_probe = task(&app, vec![even]);
        for (i, latency) in [40, 10, 30, 20].into_iter().enumerate() {
            app.db.insert_pings(even, &[(even_probe, wide_base + i as i64, latency)]).unwrap();
        }
        assert_eq!(app.db.ping_records(even, Span::minutes(wide_base, 180)).unwrap().0[0]["latency"], 25);
        // An odd count is its middle reading, with the ranks around it far apart.
        let odd = node(&app, "odd", true);
        let odd_probe = task(&app, vec![odd]);
        for (i, latency) in [20, 900, 30].into_iter().enumerate() {
            app.db.insert_pings(odd, &[(odd_probe, wide_base + i as i64, latency)]).unwrap();
        }
        assert_eq!(app.db.ping_records(odd, Span::minutes(wide_base, 180)).unwrap().0[0]["latency"], 30);

        // Several buckets: each row is stamped with its own bucket's start.
        let grid = node(&app, "grid", true);
        let grid_probe = task(&app, vec![grid]);
        // Three whole buckets in the past, whatever second the suite runs at.
        let since = wide_base - 3 * 180;
        for i in 0..3 {
            app.db.insert_pings(grid, &[(grid_probe, since + i * 180 + 7, 20)]).unwrap();
        }
        let rows = app.db.ping_records(grid, Span::minutes(since, 180)).unwrap().0;
        let stamps: Vec<_> = rows.iter().map(|r| r["ts"].clone()).collect();
        assert_eq!(stamps, [since, since + 180, since + 360].map(|t| json!(t)));
    }

    /// What a window lost is the proportion of its samples lost, and only the hub
    /// can determine it: `close_bucket` divides within each bucket and keeps the
    /// quotient, so the denominators are gone by the time a reader sees the rows.
    /// Averaging the bucket percentages would weight a bucket holding one sample
    /// equally with one holding twelve, and unequal buckets are the ordinary case
    /// rather than an edge one. The window's first and last are partial by
    /// construction, and a probe that starts, stops, loses its node or skips a
    /// round on a slow resolver produces more.
    #[test]
    fn a_probe_reports_the_share_of_the_window_it_lost_not_the_mean_of_its_buckets() {
        let app = app();
        let id = node(&app, "n", true);
        let probe = task(&app, vec![id]);
        let base = Utc::now().timestamp() / 60 * 60 - 120;
        // A full minute at five seconds per round with no loss, then a minute
        // holding one sample, which was lost, before the probe stopped.
        for i in 0..12 {
            app.db.insert_pings(id, &[(probe, base + i * 5, 20)]).unwrap();
        }
        app.db.insert_pings(id, &[(probe, base + 60, -1)]).unwrap();

        let (rows, loss) = app.db.ping_records(id, Span::minutes(base, 60)).unwrap();
        let per_bucket: Vec<i64> = rows.iter().map(|r| r["loss"].as_i64().unwrap_or(0)).collect();
        assert_eq!(per_bucket, vec![0, 100], "the buckets are right about themselves");

        // Their mean is 50%, while one round of thirteen did not answer.
        let window = loss.get(probe.to_string()).and_then(|v| v.as_f64()).expect("this probe lost one");
        assert!((window - 100.0 / 13.0).abs() < 1e-9, "{window}");
        assert!(window < 8.0, "the window lost {window}%, not the 50% its buckets average to");
    }

    #[test]
    fn the_public_view_hides_private_nodes_and_sensitive_fields() {
        let app = app();
        node(&app, "hidden", false);
        let open = node(&app, "open", true);
        app.db.save_facts(open, &json!({"hostname": "vps-1"}), "198.51.100.9", "").unwrap();

        // A live report, so the public view has metrics to strip. `hostname` is
        // what a node token in the wrong hands can insert, and what the agent
        // repository could add to the contract.
        let _held = connect(
            &app,
            open,
            json!({"boot_id": "abc", "net_rx_total": 134_000_000_000i64, "cpu": 1.0, "iface": "eth1",
                   "hostname": "db-prod-01", "ip": "203.0.113.7", "total_rx": 1}),
        );

        let public = visible_nodes(&app, false).unwrap();
        assert_eq!(public.len(), 1, "a node marked private must not be listed");
        assert_eq!(public[0]["name"], "open");
        // Disclosing the token would let any visitor impersonate the node.
        for hidden in ["ip", "addresses", "ipv4_auto", "ipv6_auto", "remark", "hostname", "token", "interval"]
        {
            assert!(public[0].get(hidden).is_none(), "{hidden} must not be public");
        }
        assert!(
            !serde_json::to_string(&public).unwrap().contains("token-of-open"),
            "no node's token may appear anywhere in a public payload"
        );
        // Raw kernel counters would disclose the machine's lifetime traffic, and
        // anything the contract does not name is not published at all, the report
        // coming from a machine holding one node's token.
        for hidden in ["boot_id", "net_rx_total", "net_tx_total", "hostname", "ip"] {
            assert!(public[0]["metrics"].get(hidden).is_none(), "{hidden} must not be public");
        }
        assert_eq!(public[0]["metrics"]["cpu"], 1.0, "the rest of the report still goes out");
        assert!(public[0]["metrics"].get("iface").is_none(), "the interface list is the panel's");

        let admin = visible_nodes(&app, true).unwrap();
        assert_eq!(admin.len(), 2);
        assert_eq!(admin[0]["ip"], "198.51.100.9");
        assert_eq!(admin[0]["remark"], "secret note");
        assert!(
            !serde_json::to_string(&admin).unwrap().contains("token-of-open"),
            "the token is read on its own, never beside what agents report"
        );
        // The panel reads `iface` and nothing else the contract leaves out.
        assert_eq!(admin[0]["metrics"]["iface"], "eth1");
        for hidden in ["boot_id", "net_rx_total", "hostname", "ip"] {
            assert!(admin[0]["metrics"].get(hidden).is_none(), "{hidden} is not part of the panel's frame");
        }
        // The traffic inside `metrics` is the hub's, whatever the report claimed.
        for view in [&public[0], &admin[0]] {
            assert_eq!(view["metrics"]["total_rx"], view["total_rx"]);
            assert_eq!(view["metrics"]["month_tx"], view["month_tx"]);
        }
    }

    /// The panel splits `iface` as text; anything else reaching it would break
    /// the page.
    #[test]
    fn only_a_text_iface_reaches_the_panel() {
        let app = app();
        let id = node(&app, "open", true);
        for iface in [json!(7), json!({"name": "eth1"}), json!(["eth1"]), json!(false), json!(null)] {
            let mut report = full_report();
            report["iface"] = iface.clone();
            let _held = connect(&app, id, report);
            let admin = visible_nodes(&app, true).unwrap();
            assert!(admin[0]["metrics"].get("iface").is_none(), "{iface}");
            assert_eq!(admin[0]["metrics"]["cpu"], 12.5, "{iface}: the rest of the report still goes out");
        }
    }

    /// One address per family, marked with where it came from.
    #[test]
    fn a_node_shows_the_address_it_is_reached_by() {
        let rows = |ip, held, pins| -> Vec<String> {
            addresses([ip, ""], held, pins).into_iter().map(|(a, source)| format!("{a} {source}")).collect()
        };
        let none = ("", "");
        // A public interface is the machine; a different exit in front of it is a
        // proxy and stays out.
        assert_eq!(
            rows("2001:db8::2", ("203.0.113.7", "2001:db8::2"), none),
            ["203.0.113.7 interface", "2001:db8::2 interface"]
        );
        assert_eq!(rows("198.51.100.1", ("203.0.113.7", ""), none), ["203.0.113.7 interface"]);
        // NAT: the exit replaces the private interface address, which nobody
        // outside can use.
        assert_eq!(rows("203.0.113.7", ("10.10.2.250", ""), none), ["203.0.113.7 exit"]);
        assert_eq!(rows("203.0.113.7", ("100.64.0.9", ""), none), ["203.0.113.7 exit"]);
        // An LXC guest behind NAT with a public /128, reached over v4 by a current
        // agent...
        assert_eq!(
            rows("203.0.113.7", ("10.10.1.5", "2401:b60:1c::5"), none),
            ["203.0.113.7 exit", "2401:b60:1c::5 interface"]
        );
        // ...and over v6 by an older one reporting the ULA ahead of it.
        assert_eq!(rows("2401:b60:1c::5", ("10.10.1.5", "fd42:43af::1"), none), ["2401:b60:1c::5 exit"]);
        // NAT66: a private v4 and a ULA v6, the session over v4 and a second
        // connection over v6. Each exit stands in for its own family's address,
        // and the one in a family the interface lacks is a translator again.
        let both = |held| -> Vec<String> {
            addresses(["203.0.113.7", "2001:db8:1::9"], held, none)
                .into_iter()
                .map(|(a, source)| format!("{a} {source}"))
                .collect()
        };
        assert_eq!(both(("10.0.0.5", "fd00::5")), ["203.0.113.7 exit", "2001:db8:1::9 exit"]);
        assert_eq!(both(("10.0.0.5", "")), ["203.0.113.7 exit"]);
        assert_eq!(both(("10.0.0.5", "2401:b60:1c::5")), ["203.0.113.7 exit", "2401:b60:1c::5 interface"]);
        // Behind a transparent proxy the exit is the proxy's; the home line can
        // only be set by hand.
        let home = ("192.168.1.5", "2409:8a1e::5");
        assert_eq!(rows("198.51.100.77", home, none), ["198.51.100.77 exit", "2409:8a1e::5 interface"]);
        assert_eq!(
            rows("198.51.100.77", home, ("203.0.113.50", "")),
            ["203.0.113.50 manual", "2409:8a1e::5 interface"]
        );
        // A pin wins over a public interface too, and may name a private address
        // for use on the LAN.
        assert_eq!(
            rows("", ("203.0.113.7", "2001:db8::5"), ("", "2001:db8::9")),
            ["203.0.113.7 interface", "2001:db8::9 manual"]
        );
        assert_eq!(rows("203.0.113.7", ("10.0.0.2", ""), ("10.0.0.2", "")), ["10.0.0.2 manual"]);
        // No interface in the exit's family: a translator (NAT64, WARP) that does
        // not lead to the machine.
        assert_eq!(rows("104.28.1.1", ("", "2001:db8::5"), none), ["2001:db8::5 interface"]);
        // An address reported under the other family's name is not that family's.
        assert_eq!(rows("203.0.113.7", ("2001:db8::5", ""), none), ["203.0.113.7 exit"]);
        // Nothing public anywhere: hub and node share a network, and the private
        // addresses are all there is.
        assert_eq!(rows("192.168.1.2", ("192.168.1.5", ""), none), ["192.168.1.5 interface"]);
        assert_eq!(
            rows("fd00::2", ("10.0.0.2", "fd00::5"), none),
            ["10.0.0.2 interface", "fd00::5 interface"]
        );
        assert_eq!(
            rows("198.18.0.1", ("192.168.1.5", ""), none),
            ["192.168.1.5 interface"],
            "a TUN proxy's fake-IP range is not public"
        );
        // With no interface reported the connection is all there is, and nothing
        // says it is not the machine's own.
        assert_eq!(rows("203.0.113.7", none, none), ["203.0.113.7 connection"]);
        assert_eq!(rows("", ("10.0.0.2", ""), none), ["10.0.0.2 interface"]);
        assert!(rows("", none, none).is_empty());

        // The panel gets the list, and per family what shows with the pin
        // cleared.
        let app = app();
        let id = node(&app, "n", true);
        app.db
            .save_facts(id, &json!({"ipv4": "10.10.1.5", "ipv6": "2401:b60:1c::5"}), "203.0.113.7", "")
            .unwrap();
        let patch: NodePatch = serde_json::from_value(json!({"ipv4_pin": "198.51.100.50"})).unwrap();
        app.db.update_node(id, &patch).unwrap();
        let view = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(
            view["addresses"],
            json!([{"address": "198.51.100.50", "source": "manual"}, {"address": "2401:b60:1c::5", "source": "interface"}])
        );
        assert_eq!(
            (&view["ipv4_auto"], &view["ipv6_auto"]),
            (&json!("203.0.113.7"), &json!("2401:b60:1c::5"))
        );

        // Private addresses show only when nothing public is known, so the pin
        // the other family keeps decides: v4 falls back to nothing while the v6
        // pin stands.
        let lan = node(&app, "lan", true);
        app.db
            .save_facts(lan, &json!({"ipv4": "192.168.1.5", "ipv6": "fd00::5"}), "192.168.1.2", "")
            .unwrap();
        let patch: NodePatch = serde_json::from_value(json!({"ipv6_pin": "2001:db8::9"})).unwrap();
        app.db.update_node(lan, &patch).unwrap();
        let view = visible_nodes(&app, true).unwrap().into_iter().find(|v| v["id"] == lan).unwrap();
        assert_eq!((&view["ipv4_auto"], &view["ipv6_auto"]), (&json!(""), &json!("fd00::5")));
    }

    #[tokio::test]
    async fn rotating_a_token_closes_the_session_the_old_one_opened() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        let mut rx = connect(&app, id, Value::Null);

        let response = reset_token(Admin, axum::extract::State(app.clone()), Path(id)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let issued = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
        let read = node_token(Admin, axum::extract::State(app.clone()), Path(id)).await;
        assert_eq!(
            axum::body::to_bytes(read.into_body(), 1024).await.unwrap(),
            issued,
            "the panel reads the new token"
        );
        // The agent loop selects on this receiver, so a closed channel is how it
        // learns to stop. `try_recv`, because `recv().await` on a channel
        // incorrectly left open would hang the suite rather than fail it.
        assert!(
            matches!(rx.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)),
            "the old agent's channel must be closed"
        );
        assert!(app.agents.read().unwrap().is_empty(), "the node must read as offline at once");
    }

    /// A batch writes to every selected node or to none, accepts only what a
    /// selection can share, and a group reaches the status page.
    #[tokio::test]
    async fn a_batch_edit_applies_to_all_selected_nodes_or_none() {
        let app = std::sync::Arc::new(app());
        let state = || axum::extract::State(app.clone());
        let (a, b, c) = (node(&app, "a", true), node(&app, "b", true), node(&app, "c", true));
        let batch = |ids: Vec<i64>, patch: Value| {
            Ok(Json(NodeBatch { ids, patch: serde_json::from_value(patch).unwrap() }))
        };
        let group = |id| app.db.node(id).unwrap().unwrap().group;

        let r =
            update_nodes(Admin, state(), batch(vec![a, b, a], json!({"group": " 香港 ", "notify": true})))
                .await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!((group(a), group(b), group(c)), ("香港".into(), "香港".into(), String::new()));
        assert!(app.db.node(b).unwrap().unwrap().notify);

        // One id gone: nothing is written, not even to the nodes still there.
        let r = update_nodes(Admin, state(), batch(vec![a, 999], json!({"group": "东京"}))).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        assert_eq!(group(a), "香港", "a refused batch leaves every node as it was");

        // Only the listed fields deserialize, so the extractor refuses the rest.
        for refused in [
            json!({"name": "x"}),
            json!({"ipv4_pin": "1.2.3.4"}),
            json!({"public": false}),
            json!({"public_remark": "x"}),
        ] {
            assert!(serde_json::from_value::<BatchPatch>(refused.clone()).is_err(), "{refused}");
        }
        // Counted in characters, not bytes: thirteen of them take 39 bytes.
        let r = update_nodes(Admin, state(), batch(vec![a], json!({"group": "港".repeat(MAX_GROUP)}))).await;
        assert_eq!(r.status(), StatusCode::OK);
        let r =
            update_nodes(Admin, state(), batch(vec![a], json!({"group": "港".repeat(MAX_GROUP + 1)}))).await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            update_nodes(Admin, state(), batch(vec![], json!({"notify": false}))).await.status(),
            StatusCode::BAD_REQUEST
        );

        assert!(live_snapshot(&app, false).as_str().contains(r#""group":"香港""#), "the group is public");
    }

    /// The public note reaches visitors trimmed, and one too long for every
    /// frame, or one carrying a line break, is refused rather than cut.
    #[tokio::test]
    async fn a_public_remark_is_bounded_and_reaches_visitors() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        let put = |text: String| {
            let patch = serde_json::from_value(json!({ "public_remark": text })).unwrap();
            update_node(Admin, axum::extract::State(app.clone()), Path(id), Ok(Json(patch)))
        };

        assert_eq!(put("港".repeat(MAX_PUBLIC_REMARK + 1)).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(put("一行\n两行".into()).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(put(" CN2 GIA ".into()).await.status(), StatusCode::OK);
        let public = &visible_nodes(&app, false).unwrap()[0];
        assert_eq!((&public["public_remark"], &public["remark"]), (&json!("CN2 GIA"), &Value::Null));
        // Counted in characters, not bytes.
        assert_eq!(put("港".repeat(MAX_PUBLIC_REMARK)).await.status(), StatusCode::OK);
    }

    /// What the panel saves is what an anonymous visitor reads, under the same
    /// condition as the node list. Each theme keeps its own settings, and only
    /// an installed theme takes a write.
    #[tokio::test]
    async fn saved_theme_settings_reach_visitors_while_the_status_page_is_open() {
        let themes = crate::TempDir::new("theme-config");
        let aurora = themes.0.join("aurora");
        std::fs::create_dir_all(aurora.join("dist")).unwrap();
        std::fs::write(aurora.join("dist/index.html"), "").unwrap();
        std::fs::write(
            aurora.join("theme.json"),
            r#"{"name":"极光","short":"aurora","description":"","version":"1","author":"a","url":""}"#,
        )
        .unwrap();
        let app = std::sync::Arc::new(App { themes: themes.0.clone(), ..app() });
        let state = || axum::extract::State(app.clone());
        let read = |short: &str| theme_config(state(), HeaderMap::new(), Path(short.to_owned()));
        let body = |r: Response| async { axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap() };
        let save = |short: &str, values: &Value| {
            save_theme_config(
                Admin,
                state(),
                Path(short.to_owned()),
                Json(values.as_object().unwrap().clone()),
            )
        };
        let stored = |short: &'static str| async move {
            serde_json::from_slice::<Value>(&body(read(short).await).await).unwrap()
        };

        assert_eq!(stored("default").await, json!({}), "nothing saved reads as no overrides");
        let values = json!({"notice": "维护中", "show_price": false});
        let other = json!({"notice": "极光"});
        assert_eq!(save("default", &values).await.status(), StatusCode::NO_CONTENT);
        assert_eq!(save("aurora", &other).await.status(), StatusCode::NO_CONTENT);
        assert_eq!(stored("default").await, values, "each theme keeps its own settings");
        assert_eq!(stored("aurora").await, other);

        let missing = save("solar", &values).await;
        assert_eq!(missing.status(), StatusCode::BAD_REQUEST, "a theme that is not installed takes no write");
        assert_eq!(stored("solar").await, json!({}), "and nothing is stored for it");
        assert_eq!(read("../etc").await.status(), StatusCode::NOT_FOUND);

        app.db.set("public_page", "off").unwrap();
        assert_eq!(
            read("default").await.status(),
            StatusCode::UNAUTHORIZED,
            "a closed status page hides them too"
        );
    }

    /// Days to expiry are counted on the hub's calendar and are public, like the
    /// date itself; no date counts nothing.
    #[test]
    fn days_to_expiry_follow_the_hubs_calendar() {
        let app = app();
        let id = node(&app, "a", true);
        let expires_in = || visible_nodes(&app, false).unwrap()[0]["expires_in"].clone();
        assert_eq!(expires_in(), Value::Null);
        let today = Local::now().date_naive();
        for days in [3, 0, -1] {
            app.db.set_expiry(id, &(today + chrono::Duration::days(days)).to_string()).unwrap();
            assert_eq!(expires_in(), json!(days));
        }
    }

    /// A write naming a node that no longer exists, such as one deleted from
    /// another tab, is refused rather than reported as saved.
    #[tokio::test]
    async fn writes_to_a_missing_node_are_not_found() {
        let app = std::sync::Arc::new(app());
        let state = || axum::extract::State(app.clone());
        let patch = Ok(Json(NodePatch { notify: Some(true), ..Default::default() }));
        assert_eq!(update_node(Admin, state(), Path(9), patch).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(delete_node(Admin, state(), Path(9)).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(reset_token(Admin, state(), Path(9)).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(node_token(Admin, state(), Path(9)).await.status(), StatusCode::NOT_FOUND);
        let traffic = Json(TrafficPatch { total_rx: Some(1), ..Default::default() });
        assert_eq!(patch_traffic(Admin, state(), Path(9), traffic).await.status(), StatusCode::NOT_FOUND);
    }

    /// Deleting a node must reach the connection it opened, for the same reason
    /// rotating its token does, and a node created afterwards inherits nothing.
    #[tokio::test]
    async fn deleting_a_node_closes_its_session_so_the_next_id_does_not_inherit_it() {
        let app = std::sync::Arc::new(app());
        let old = node(&app, "old", true);
        let mut rx = connect(&app, old, json!({"cpu": 42.0}));

        assert_eq!(
            delete_node(Admin, axum::extract::State(app.clone()), Path(old)).await.status(),
            StatusCode::OK
        );
        assert!(
            matches!(rx.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)),
            "the deleted node's agent must be told to go"
        );

        let fresh = node(&app, "fresh", true);
        assert_ne!(fresh, old, "a deleted node's id is not issued again");
        let nodes = visible_nodes(&app, true).unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0]["online"], json!(false), "a node nobody deployed is not online");
        assert_eq!(nodes[0]["metrics"], Value::Null, "and it has nobody else's metrics");
    }

    /// Values set by hand take the place of automatic ones, so each is held to
    /// what the automatic value would have to be, and of the three only the
    /// country reaches the status page. The create path stores none of them.
    #[tokio::test]
    async fn values_set_by_hand_are_checked_and_only_the_country_goes_public() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        app.db.save_facts(id, &json!({}), "198.51.100.77", "198.51.100.77").unwrap();
        app.db.set_country(id, "SG", "198.51.100.77").unwrap();
        let put = |patch: Value| {
            update_node(
                Admin,
                axum::extract::State(app.clone()),
                Path(id),
                Ok(Json(serde_json::from_value(patch).unwrap())),
            )
        };
        for bad in [
            json!({"country_pin": "CHN"}),
            json!({"country_pin": "中国"}),
            json!({"country_pin": "C1"}),
            json!({"ipv4_pin": "2409:8a1e::5"}),
            json!({"ipv4_pin": "203.0.113.9:22"}),
            json!({"ipv4_pin": "203.0.113.256"}),
            json!({"ipv6_pin": "203.0.113.9"}),
            json!({"ipv6_pin": "[2409:8a1e::5]:22"}),
        ] {
            assert_eq!(put(bad.clone()).await.status(), StatusCode::BAD_REQUEST, "accepted {bad}");
        }
        let typed =
            json!({"country_pin": " cn ", "ipv4_pin": " 203.0.113.9 ", "ipv6_pin": "2409:8A1E:0::0088"});
        assert_eq!(put(typed).await.status(), StatusCode::OK);
        let stored = app.db.node(id).unwrap().unwrap();
        assert_eq!(
            (stored.country_pin.as_str(), stored.ipv4_pin.as_str(), stored.ipv6_pin.as_str()),
            ("CN", "203.0.113.9", "2409:8a1e::88"),
            "stored canonical"
        );

        let public = visible_nodes(&app, false).unwrap()[0].to_string();
        assert!(public.contains(r#""country":"CN""#), "the pin replaces the looked-up country: {public}");
        assert!(
            !public.contains("203.0.113.9") && !public.contains("2409:8a1e::88") && !public.contains("SG")
        );
        let full = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(
            (full["country_auto"].as_str(), full["ipv4_pin"].as_str()),
            (Some("SG"), Some("203.0.113.9"))
        );

        // A hello leaves the pins alone; empty returns each to automatic.
        app.db.save_facts(id, &json!({}), "198.51.100.88", "198.51.100.88").unwrap();
        assert_eq!(app.db.node(id).unwrap().unwrap().ipv4_pin, "203.0.113.9");
        assert_eq!(
            put(json!({"country_pin": "", "ipv4_pin": " ", "ipv6_pin": ""})).await.status(),
            StatusCode::OK
        );
        let stored = app.db.node(id).unwrap().unwrap();
        assert!(stored.country_pin.is_empty() && stored.ipv4_pin.is_empty() && stored.ipv6_pin.is_empty());
        assert_eq!(
            visible_nodes(&app, false).unwrap()[0]["country"],
            "",
            "back to the lookup, which the new address left owing"
        );
    }

    /// Both writers enforce the same limits, so nothing the update path refuses
    /// is reachable through the create path, which takes a whole `Node`.
    #[tokio::test]
    async fn both_write_paths_refuse_the_same_out_of_range_values() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        for bad in [
            json!({"name": "x", "traffic_reset_day": 99}),
            json!({"name": "x", "price": -5.0}),
            json!({"name": "x", "traffic_limit": -1}),
            json!({"name": "x", "currency": "USDT"}),
            json!({"name": "x", "currency": "港币"}),
            json!({"name": "x", "billing_cycle": "0m"}),
            json!({"name": "x", "billing_cycle": "1201m"}),
            json!({"name": "x", "billing_cycle": "weekly"}),
            json!({"name": "x", "traffic_reset_time": 86_400}),
            json!({"name": "x", "billing_timezone": "UTC+8"}),
            json!({"name": "x", "billing_timezone": "../zoneinfo/UTC"}),
            json!({"name": "x", "traffic_base": 1023}),
            json!({"name": "x", "traffic_base": 0}),
            json!({"name": "名".repeat(MAX_NAME + 1)}),
        ] {
            let created = create_node(
                Admin,
                axum::extract::State(app.clone()),
                panel_headers(),
                Ok(Json(serde_json::from_value(bad.clone()).unwrap())),
            )
            .await;
            assert_eq!(created.status(), StatusCode::BAD_REQUEST, "create accepted {bad}");
            let updated = update_node(
                Admin,
                axum::extract::State(app.clone()),
                Path(id),
                Ok(Json(serde_json::from_value(bad.clone()).unwrap())),
            )
            .await;
            assert_eq!(updated.status(), StatusCode::BAD_REQUEST, "update accepted {bad}");
        }
        assert_eq!(app.db.nodes().unwrap().len(), 1, "nothing was created");
        let longest = json!({"name": "名".repeat(MAX_NAME)});
        let created = create_node(
            Admin,
            axum::extract::State(app.clone()),
            panel_headers(),
            Ok(Json(serde_json::from_value(longest.clone()).unwrap())),
        );
        assert_eq!(created.await.status(), StatusCode::OK, "the longest name is accepted on create");
        let updated = update_node(
            Admin,
            axum::extract::State(app.clone()),
            Path(id),
            Ok(Json(serde_json::from_value(longest).unwrap())),
        );
        assert_eq!(updated.await.status(), StatusCode::OK, "and on update");
        let decimal = json!({"traffic_base": 1000});
        let updated = update_node(
            Admin,
            axum::extract::State(app.clone()),
            Path(id),
            Ok(Json(serde_json::from_value(decimal).unwrap())),
        );
        assert_eq!(updated.await.status(), StatusCode::OK);
        assert_eq!(app.db.node(id).unwrap().unwrap().traffic_base, 1000);
    }

    /// A length with a name is stored under it, so a theme built for hub 1.3.0
    /// still labels it.
    #[tokio::test]
    async fn currency_and_cycle_are_stored_in_one_spelling() {
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        for (sent, currency, cycle) in [
            (json!({"currency": " hkd ", "billing_cycle": "60m"}), "HKD", "60m"),
            (json!({"billing_cycle": "12m"}), "HKD", "yearly"),
            (json!({"billing_cycle": "once"}), "HKD", "once"),
        ] {
            let put = update_node(
                Admin,
                State(app.clone()),
                Path(id),
                Ok(Json(serde_json::from_value(sent).unwrap())),
            );
            assert_eq!(put.await.status(), StatusCode::OK);
            let stored = app.db.node(id).unwrap().unwrap();
            assert_eq!((stored.currency.as_str(), stored.billing_cycle.as_str()), (currency, cycle));
        }
    }

    /// A stream outlives the request that opened it, so everything the handshake
    /// tested must be re-read rather than captured -- both answers, not one. The
    /// admin frame carries every node's address and private notes, and the public frame
    /// is what switching the status page off is meant to withdraw; a socket
    /// surviving either decision would continue sending what was withdrawn.
    #[test]
    fn a_stream_re_reads_both_answers_its_handshake_tested() {
        let app = app();
        let hash = sha256("live-token");
        app.db.create_session(&hash, Utc::now().timestamp() + 3_600).unwrap();

        assert_eq!(stream_audience(&app, Some(&hash)), Some(true), "a live session gets the admin frame");
        assert_eq!(stream_audience(&app, None), Some(false), "an anonymous stream gets the public one");

        // Signing out, another device revoking this one, a password change and a
        // restore all manifest as this row disappearing.
        app.db.drop_session(&hash).unwrap();
        assert_eq!(stream_audience(&app, Some(&hash)), None, "a revoked session must end its stream");

        // The other half. `live_ws` refuses a new anonymous connection from here
        // and `nodes` answers 401, so a stream that continued was the only
        // remaining route, for as long as the tab stayed open.
        app.db.create_session(&hash, Utc::now().timestamp() + 3_600).unwrap();
        app.db.set("public_page", "off").unwrap();
        assert_eq!(stream_audience(&app, None), None, "closing the status page must end anonymous streams");
        assert_eq!(stream_audience(&app, Some(&hash)), Some(true), "a signed-in operator still gets theirs");
    }

    #[tokio::test]
    async fn a_closed_status_page_and_a_sibling_origin_see_no_admin_data() {
        let app = std::sync::Arc::new(app());
        app.db.create_session(&sha256("live-token"), Utc::now().timestamp() + 3_600).unwrap();
        let signed_in = |site: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::COOKIE, format!("{}=live-token", crate::auth::COOKIE).parse().unwrap());
            headers.insert("sec-fetch-site", site.parse().unwrap());
            headers
        };
        let operator = Some(Some(sha256("live-token")));
        assert_eq!(stream_viewer(&app, &signed_in("same-origin")), operator);
        assert_eq!(
            stream_viewer(&app, &signed_in("same-site")),
            Some(None),
            "a sibling's script is a visitor"
        );
        assert_eq!(stream_viewer(&app, &HeaderMap::new()), Some(None));

        app.db.set("public_page", "off").unwrap();
        assert_eq!(stream_viewer(&app, &signed_in("same-origin")), operator);
        assert_eq!(stream_viewer(&app, &signed_in("same-site")), None);
        assert_eq!(stream_viewer(&app, &HeaderMap::new()), None);
        assert_eq!(nodes(State(app.clone()), HeaderMap::new()).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(nodes(State(app), signed_in("same-origin")).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn only_the_admin_node_list_is_marked_no_transform() {
        let app = std::sync::Arc::new(app());
        app.db.create_session(&sha256("live-token"), Utc::now().timestamp() + 3_600).unwrap();
        let mut signed_in = HeaderMap::new();
        signed_in.insert(header::COOKIE, format!("{}=live-token", crate::auth::COOKIE).parse().unwrap());
        let cache = |res: Response| res.headers().get(header::CACHE_CONTROL).cloned();
        assert_eq!(cache(nodes(State(app.clone()), signed_in).await).unwrap(), "no-store, no-transform");
        assert_eq!(cache(nodes(State(app), HeaderMap::new()).await), None, "the public list compresses");
    }

    /// The public list a browser asks for gzipped is the stream's compressed
    /// frame, the same bytes for every request until the frame expires.
    #[tokio::test]
    async fn the_public_node_list_reuses_the_compressed_frame() {
        let app = std::sync::Arc::new(app());
        node(&app, "listed", true);
        let ask = |encoding: &'static str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_ENCODING, encoding.parse().unwrap());
            headers
        };
        let res = nodes(State(app.clone()), ask("br, gzip, deflate")).await;
        assert_eq!(res.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(res.headers()[header::VARY], "accept-encoding");
        let body = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert_eq!(body, live_gzip(&app), "the frame the streams send");

        for refused in ["identity", "gzip;q=0", "br", "*"] {
            let res = nodes(State(app.clone()), ask(refused)).await;
            assert!(res.headers().get(header::CONTENT_ENCODING).is_none(), "{refused}");
        }
        assert!(nodes(State(app.clone()), ask("GZIP; q=0.5"))
            .await
            .headers()
            .contains_key(header::CONTENT_ENCODING));

        // The admin list is never compressed, asked or not.
        app.db.create_session(&sha256("live-token"), Utc::now().timestamp() + 3_600).unwrap();
        let mut signed_in = ask("gzip");
        signed_in.insert(header::COOKIE, format!("{}=live-token", crate::auth::COOKIE).parse().unwrap());
        assert!(nodes(State(app), signed_in).await.headers().get(header::CONTENT_ENCODING).is_none());
    }

    /// The keys each audience receives, listed: a field added to `NodeView`
    /// fails here until it is placed on one side or the other.
    #[test]
    fn each_view_carries_exactly_its_listed_fields() {
        let mut sorted = PUBLIC_METRICS;
        sorted.sort_unstable();
        assert_eq!(sorted, PUBLIC_METRICS, "MetricsView writes them in this order");

        let app = app();
        let id = node(&app, "n", true);
        let _held = connect(&app, id, full_report());
        let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        let public = [
            "agent_version",
            "arch",
            "billing_cycle",
            "country",
            "cpu_cores",
            "cpu_name",
            "currency",
            "day_rx",
            "day_tx",
            "disk_total",
            "expires_at",
            "expires_in",
            "group",
            "id",
            "kernel",
            "last_seen",
            "last_seen_ago",
            "mem_total",
            "metrics",
            "month_rx",
            "month_start",
            "month_tx",
            "month_used",
            "mute_until",
            "name",
            "online",
            "os",
            "price",
            "public",
            "public_remark",
            "sla_30d",
            "sort",
            "swap_total",
            "total_rx",
            "total_tx",
            "traffic_base",
            "traffic_limit",
            "traffic_mode",
            "traffic_reset_day",
            "uptime_bars",
            "virt",
        ];
        let panel = [
            "addresses",
            "billing_timezone",
            "country_auto",
            "country_pin",
            "hostname",
            "interval",
            "ip",
            "ipv4",
            "ipv4_auto",
            "ipv4_pin",
            "ipv6",
            "ipv6_auto",
            "ipv6_pin",
            "notify",
            "probe_extra",
            "remark",
            "traffic_reset_time",
            "watch_targets",
        ];
        let view = &visible_nodes(&app, false).unwrap()[0];
        assert_eq!(keys(view), public);
        assert_eq!(keys(&view["metrics"]), PUBLIC_METRICS);
        let view = &visible_nodes(&app, true).unwrap()[0];
        let mut full: Vec<&str> = public.iter().chain(&panel).copied().collect();
        full.sort_unstable();
        assert_eq!(keys(view), full);
        let mut metrics = PUBLIC_METRICS.to_vec();
        metrics.push("iface");
        metrics.sort_unstable();
        assert_eq!(keys(&view["metrics"]), metrics);
    }

    #[test]
    fn the_shared_snapshot_keeps_the_two_audiences_apart() {
        let app = app();
        let open = node(&app, "open", true);
        node(&app, "hidden", false);
        app.db.save_facts(open, &json!({"hostname": "vps-1"}), "198.51.100.9", "").unwrap();
        let _held = connect(&app, open, full_report());

        let public = live_snapshot(&app, false);
        let admin = live_snapshot(&app, true);
        // Serialized from borrowed views, the frame must keep the bytes a `json!`
        // object would write. The first assertion compares what it holds,
        // audience flag and integer or float kind of each number included; the
        // second its bytes: a `Value` sorts its keys at every level, so a frame
        // that survives the round trip unchanged has them in that order.
        for (frame, full) in [(public.as_str(), false), (admin.as_str(), true)] {
            let parsed: Value = serde_json::from_str(frame).unwrap();
            assert_eq!(parsed, json!({"nodes": visible_nodes(&app, full).unwrap(), "admin": full}));
            assert_eq!(parsed.to_string(), frame);
        }
        // Caching must never let one audience's payload reach the other.
        assert!(!public.as_str().contains("198.51.100.9"), "the public frame must carry no address");
        assert!(!public.as_str().contains("hidden"), "the public frame must carry no private node");
        assert!(admin.as_str().contains("198.51.100.9") && admin.as_str().contains("hidden"));

        // Two reads over unchanged data prove nothing, since a rebuild returns the
        // same bytes, so the data is modified first.
        node(&app, "late", true);
        assert_eq!(live_snapshot(&app, false), public, "the frame is reused, not rebuilt per viewer");

        let mut unpacked = String::new();
        std::io::Read::read_to_string(&mut flate2::read::GzDecoder::new(&live_gzip(&app)[..]), &mut unpacked)
            .unwrap();
        assert_eq!(unpacked, public.as_str(), "the gzipped frame is the same frame");
        assert_eq!(live_gzip(&app).as_ptr(), live_gzip(&app).as_ptr(), "compressed once per frame");
    }

    #[test]
    fn a_clock_stepping_backwards_does_not_pin_a_stale_frame() {
        let app = app();
        node(&app, "first", true);
        live_snapshot(&app, false);

        // NTP correcting a fresh boot leaves the cached stamp in the future, which
        // does not constitute a young frame.
        app.snapshot.write().unwrap()[0].at = Utc::now().timestamp_millis() + 60_000;
        node(&app, "added-after", true);
        assert!(live_snapshot(&app, false).as_str().contains("added-after"));
    }

    /// The panel sends only a name, and expects the node just added to appear in
    /// the frame it is already streaming.
    #[tokio::test]
    async fn a_node_added_from_the_panel_needs_only_a_name_and_shows_up_at_once() {
        let app = std::sync::Arc::new(app());
        node(&app, "existing", true);
        assert!(!live_snapshot(&app, true).as_str().contains("added"));

        let added: Node = serde_json::from_value(json!({"name": "added"})).unwrap();
        // The defaults the panel relies on by omitting them, `public` above all:
        // the alternative would publish a node that was never published.
        assert!(added.public);
        assert_eq!(added.billing_cycle, "monthly");
        assert_eq!(added.traffic_reset_day, 1);

        let created = create_node(Admin, State(app.clone()), panel_headers(), Ok(Json(added))).await;
        assert_eq!(created.status(), StatusCode::OK);
        // Frames are cached for nearly two seconds, so without dropping the cache
        // the node just added would disappear from the list.
        assert!(live_snapshot(&app, true).as_str().contains("added"));

        // A name consisting only of spaces is refused and leaves no node behind.
        let blank = Json(serde_json::from_value::<Node>(json!({"name": "   "})).unwrap());
        let refused = create_node(Admin, State(app.clone()), panel_headers(), Ok(blank)).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.nodes().unwrap().len(), 2);
    }

    /// Every gate on the anonymous route, in the order a batch install encounters
    /// them: closed, wrong key, open, expired, closed manually.
    #[tokio::test]
    async fn registration_only_works_inside_a_window_the_panel_opened() {
        let app = std::sync::Arc::new(app());
        let register = |key: Option<&str>, name: &str| {
            let mut headers = HeaderMap::new();
            if let Some(key) = key {
                headers.insert("authorization", format!("Bearer {key}").parse().unwrap());
            }
            agent_register(
                State(app.clone()),
                ConnectInfo("198.51.100.7:40000".parse().unwrap()),
                headers,
                name.to_owned(),
            )
        };

        // Nothing was opened, so no key is correct.
        assert_eq!(register(Some("guess"), "a").await.status(), StatusCode::FORBIDDEN);
        assert!(app.db.nodes().unwrap().is_empty());

        assert_eq!(open_register(Admin, State(app.clone()), panel_headers()).await.status(), StatusCode::OK);
        let key = app.db.get("register_key").unwrap();
        assert!(register_left(&app) > REGISTER_WINDOW - 5, "the panel counts down from the full hour");
        assert_eq!(register(Some("guess"), "a").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(register(None, "a").await.status(), StatusCode::FORBIDDEN);
        assert!(app.db.nodes().unwrap().is_empty());

        let issued = register(Some(&key), "  web-01\n").await;
        assert_eq!(issued.status(), StatusCode::OK);
        let token = axum::body::to_bytes(issued.into_body(), usize::MAX).await.unwrap().to_vec();
        let token = String::from_utf8(token).unwrap();
        // The purpose of the route: what returned is a token an agent can connect
        // with, not merely a 200.
        let id = app.db.node_by_token(&token).unwrap().expect("token opens a node");
        let node = app.db.nodes().unwrap().into_iter().find(|n| n.id == id).unwrap();
        assert_eq!(node.name, "web-01");
        // Registered nodes take the panel's defaults rather than `Node::default()`.
        assert!(node.public);
        assert_eq!(node.traffic_reset_day, 1);

        // An hour later the same key is worthless, which is what makes leaving the
        // window open harmless.
        app.db.set("register_until", &(Utc::now().timestamp() - 1).to_string()).unwrap();
        assert_eq!(register_left(&app), 0);
        assert_eq!(register(Some(&key), "b").await.status(), StatusCode::FORBIDDEN);

        // Opened under a clock eight hours fast, then corrected: a deadline
        // further ahead than one window counts as closed.
        let skewed = Utc::now().timestamp() + REGISTER_WINDOW + 8 * 3_600;
        app.db.set("register_until", &skewed.to_string()).unwrap();
        assert_eq!(register_left(&app), 0);
        assert_eq!(register(Some(&key), "b").await.status(), StatusCode::FORBIDDEN);

        // Reopened, then closed manually: the key from the open window stops
        // working.
        open_register(Admin, State(app.clone()), panel_headers()).await;
        let key = app.db.get("register_key").unwrap();
        assert_eq!(close_register(Admin, State(app.clone())).await.status(), StatusCode::NO_CONTENT);
        assert_eq!(register(Some(&key), "c").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(app.db.nodes().unwrap().len(), 1);
    }

    /// A rerun of the batch command on a registered machine keeps its node, also
    /// after the window closed, until that node is deleted from the panel.
    #[tokio::test]
    async fn a_rerun_keeps_its_node_until_the_node_is_deleted() {
        let app = std::sync::Arc::new(app());
        let register = |key: &str, held: &str| {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", format!("Bearer {key}").parse().unwrap());
            // curl omits a header whose value is empty, so a machine holding no
            // token sends none.
            if !held.is_empty() {
                headers.insert(HELD_TOKEN, held.parse().unwrap());
            }
            agent_register(
                State(app.clone()),
                ConnectInfo("198.51.100.7:40000".parse().unwrap()),
                headers,
                "web-01".to_owned(),
            )
        };
        let text = |r: Response| async {
            String::from_utf8(axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap().to_vec())
                .unwrap()
        };

        open_register(Admin, State(app.clone()), panel_headers()).await;
        let key = app.db.get("register_key").unwrap();
        let token = text(register(&key, "").await).await;
        let id = app.db.node_by_token(&token).unwrap().expect("token opens a node");

        assert_eq!(text(register(&key, &token).await).await, token);
        close_register(Admin, State(app.clone())).await;
        assert_eq!(text(register(&key, &token).await).await, token, "the token outlives its window");
        assert_eq!(app.db.nodes().unwrap().len(), 1);

        // Deleted: the held token no longer answers, so a closed window refuses
        // rather than handing back a token the agent would be refused with.
        app.db.delete_node(id).unwrap();
        assert_eq!(register(&key, &token).await.status(), StatusCode::FORBIDDEN);
        open_register(Admin, State(app.clone()), panel_headers()).await;
        let key = app.db.get("register_key").unwrap();
        let fresh = text(register(&key, &token).await).await;
        assert_ne!(fresh, token);
        assert!(app.db.node_by_token(&fresh).unwrap().is_some());
        assert_eq!(app.db.nodes().unwrap().len(), 1);
    }

    /// The name comes from an unvouched machine: markup characters are dropped,
    /// and what that leaves is trimmed. None at all, the machine's hostname
    /// withheld by `install.sh`, names the node after its id.
    #[tokio::test]
    async fn a_registered_name_loses_markup_and_is_never_blank() {
        let app = std::sync::Arc::new(app());
        open_register(Admin, State(app.clone()), panel_headers()).await;
        let key = app.db.get("register_key").unwrap();
        for (sent, stored) in
            [("", "节点 1"), ("< >", "节点 2"), ("<b>web</b>", "bweb/b"), ("Tom's \"VPS\"", "Toms VPS")]
        {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", format!("Bearer {key}").parse().unwrap());
            let reply = agent_register(
                State(app.clone()),
                ConnectInfo("198.51.100.7:40000".parse().unwrap()),
                headers,
                sent.to_owned(),
            )
            .await;
            let token = String::from_utf8(
                axum::body::to_bytes(reply.into_body(), usize::MAX).await.unwrap().to_vec(),
            )
            .unwrap();
            let id = app.db.node_by_token(&token).unwrap().expect("token opens a node");
            assert_eq!(app.db.node(id).unwrap().unwrap().name, stored, "sent {sent:?}");
        }
    }

    /// The ceiling on the anonymous route: a leaked key cannot fill the table.
    #[tokio::test]
    async fn one_window_stops_registering_at_the_limit() {
        let app = std::sync::Arc::new(app());
        open_register(Admin, State(app.clone()), panel_headers()).await;
        let key = app.db.get("register_key").unwrap();
        for i in 0..REGISTER_LIMIT {
            let n = Node { name: format!("n{i}"), ..Default::default() };
            assert!(matches!(app.db.register_node(&key, &n, &random_token()).unwrap(), db::Registration::Created));
        }
        let mut headers = HeaderMap::new();
        headers.insert("authorization", format!("Bearer {key}").parse().unwrap());
        let refused = agent_register(
            State(app.clone()),
            ConnectInfo("198.51.100.7:40000".parse().unwrap()),
            headers,
            "one-too-many".to_owned(),
        )
        .await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert_eq!(app.db.nodes().unwrap().len() as i64, REGISTER_LIMIT);
    }

    #[test]
    fn a_node_view_carries_traffic_even_while_offline() {
        let app = app();
        let id = node(&app, "n", true);
        app.db.accumulate(id, "b", (100, 100), Local::now(), None).unwrap();
        app.db.accumulate(id, "b", (900, 500), Local::now(), None).unwrap();
        app.db.touch_seen(id, 1_700_000_000, &serde_json::Value::Null).unwrap();

        let view = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(view["online"], false);
        assert_eq!(view["metrics"], Value::Null);
        assert_eq!(view["total_rx"], 800, "traffic is stored, not derived from the live state");
        assert_eq!(view["total_tx"], 400);
        // The live entry went with the connection, so "offline since" must come
        // from the node row.
        assert_eq!(view["last_seen"], 1_700_000_000);
        let ago = view["last_seen_ago"].as_i64().unwrap();
        assert!((Utc::now().timestamp() - 1_700_000_000 - ago).abs() <= 1, "counted on the hub's clock");

        node(&app, "never", true);
        assert_eq!(visible_nodes(&app, true).unwrap()[0]["last_seen_ago"], Value::Null, "never seen");
    }

    /// The stored capacities trail the reports by up to a minute, and a disk is
    /// mounted on a running machine at any moment, which the agent detects by
    /// re-reading its mount table every sample. Drawn from the stored copy, the
    /// card and the detail page would show the same host two different sizes.
    #[test]
    fn a_capacity_that_changed_since_the_last_write_is_the_reported_one() {
        let app = app();
        let id = node(&app, "n", true);
        // What the last write stored: 30 GB of disk, 1 GB of swap.
        app.db
            .touch_seen(
                id,
                1,
                &json!({"mem_total": 1_000, "swap_total": 1i64 << 30, "disk_total": 30i64 << 30}),
            )
            .unwrap();

        let offline = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(
            offline["disk_total"],
            30i64 << 30,
            "with nobody connected the stored facts are all there is"
        );

        // A 5 GB volume is mounted and swap is disabled, before the next write.
        let _held = connect(
            &app,
            id,
            json!({"mem_total": 1_000, "swap_total": 0, "disk_total": 35i64 << 30, "cpu": 1.0}),
        );
        let live = &visible_nodes(&app, true).unwrap()[0];
        assert_eq!(live["disk_total"], 35i64 << 30, "the report is the truth while the agent is connected");
        assert_eq!(live["swap_total"], 0, "swapoff means zero, not the gigabyte that was there at connect");
        assert_eq!(live["disk_total"], live["metrics"]["disk_total"], "one number, not two");
        assert_eq!(app.db.node(id).unwrap().unwrap().disk_total, 30i64 << 30, "and no extra write to get it");
    }

    /// Only anonymous streams are counted, and a slot comes back when its
    /// stream ends. `PUBLIC_STREAM_GATE` is touched by no other test.
    #[test]
    fn anonymous_streams_past_the_gate_are_refused_and_a_session_is_not() {
        let held: Vec<_> = (0..PUBLIC_STREAMS).map(|_| stream_slot(None).expect("up to the limit")).collect();
        assert!(stream_slot(None).is_err(), "the stream past the limit must be refused");
        assert!(stream_slot(Some(0)).is_ok(), "a session opens its stream with every slot taken");
        drop(held);
        assert!(stream_slot(None).is_ok(), "a finished stream gives its slot back");
    }

    #[test]
    fn authenticated_realtime_connections_use_per_account_capacity() {
        let mut held: Vec<_> = (0..STREAMS_PER_USER)
            .map(|_| stream_slot(Some(73)).expect("up to the user limit"))
            .collect();
        assert!(stream_slot(Some(73)).is_err());
        assert!(stream_slot(Some(74)).is_ok());
        held.pop();
        assert!(stream_slot(Some(73)).is_ok());
    }

    /// `span` bounds one window; this bounds how many are built concurrently.
    /// Each holds the reader for its entire scan, and the path takes no
    /// credentials. `PASSWORD_GATE` refuses the same way; `RELAY_GATE` queues
    /// briefly instead, as a batch install is one burst of legitimate requests.
    #[tokio::test]
    async fn history_queries_past_the_gate_are_refused_rather_than_queued() {
        let _serial = HISTORY_TESTS.lock().await;
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        let ask = || {
            metrics(
                State(app.clone()),
                HeaderMap::new(),
                Path(id),
                Query(Window { hours: 1, points: None, series: None }),
            )
        };

        let held: Vec<_> =
            (0..HISTORY_SLOTS).map(|_| HISTORY_GATE.try_acquire().expect("up to the limit")).collect();
        assert_eq!(ask().await.status(), StatusCode::SERVICE_UNAVAILABLE);
        drop(held);
        assert_eq!(ask().await.status(), StatusCode::OK, "a finished query gives its slot back");

        // An unauthorised caller is told so rather than asked to retry later: the
        // gate sits behind the visibility check deliberately.
        app.db.set("public_page", "off").unwrap();
        let held: Vec<_> =
            (0..HISTORY_SLOTS).map(|_| HISTORY_GATE.try_acquire().expect("up to the limit")).collect();
        assert_eq!(ask().await.status(), StatusCode::UNAUTHORIZED);
        drop(held);
    }

    /// A settings write lands whole or not at all. Changing the password drops
    /// every session and places the replacement cookie on the response, so a 400
    /// raised afterwards -- on a later key, in whatever order the map iterates --
    /// would sign the admin out of every device without explanation.
    #[tokio::test]
    async fn a_settings_write_is_all_or_nothing() {
        let app = std::sync::Arc::new(app());
        app.db.set("admin_password_hash", "the-old-hash").unwrap();
        let save = |body: Value| save_settings(Admin, State(app.clone()), HeaderMap::new(), Json(body));

        // BTreeMap order places the password first, which is the failing case.
        let refused = save(json!({"admin_password": "a-long-enough-one", "retention_days": "abc"})).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.get("admin_password_hash").as_deref(), Some("the-old-hash"));

        // A correctly named key carrying the wrong type is refused rather than
        // discarded while the response reports success.
        let refused = save(json!({"public_page": false})).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.get("public_page"), None);

        let saved = save(json!({"public_page": "off", "retention_days": "7"})).await;
        assert_eq!(saved.status(), StatusCode::OK);
        assert_eq!(app.db.get("retention_days").as_deref(), Some("7"));

        // A zone is an IANA name the host knows, or empty for its own.
        assert_eq!(save(json!({"timezone": "Asia/shanghai"})).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(app.db.get("timezone"), None);
        assert_eq!(save(json!({"timezone": "Asia/Kathmandu"})).await.status(), StatusCode::OK);
        assert_eq!(app.db.hub_zone().offset(Utc::now()).local_minus_utc(), 5 * 3_600 + 45 * 60);
        assert_eq!(save(json!({"timezone": ""})).await.status(), StatusCode::OK);
        assert_eq!(app.db.hub_zone(), Zone::System);

        // A zone stored earlier that the host no longer has: reported, and an
        // unchanged copy of it does not hold back the rest of the card.
        app.db.set("timezone", "Nowhere/Gone").unwrap();
        let id = app.db.create_node(&Node { name: "n".into(), ..Default::default() }, "lost-zone").unwrap();
        app.db.execute_for_test(&format!("UPDATE node SET billing_timezone='Atlantis/Lost' WHERE id={id}"));
        assert_eq!(
            unresolved_zones(&app),
            [("Nowhere/Gone".to_owned(), None), ("Atlantis/Lost".to_owned(), Some("n".to_owned()))]
        );
        let saved = save(json!({"site_name": "改名", "timezone": "Nowhere/Gone"})).await;
        assert_eq!(saved.status(), StatusCode::OK);
        assert_eq!(app.db.get("site_name").as_deref(), Some("改名"));
        assert_eq!(
            save(json!({"timezone": "Nowhere/Else"})).await.status(),
            StatusCode::BAD_REQUEST,
            "a new one is checked"
        );
    }

    /// A step of seconds back keeps a window open; a deadline hours ahead, left
    /// by a clock that ran fast when the window opened, closes it.
    #[test]
    fn a_deadline_past_one_window_counts_as_closed_beyond_the_slack() {
        let now = 1_700_000_000;
        assert_eq!(left_of(now + 10, now), 10);
        assert_eq!(left_of(now - 1, now), 0);
        assert_eq!(left_of(now + REGISTER_WINDOW + 2, now), REGISTER_WINDOW, "a clock stepped back 2 s");
        assert_eq!(left_of(now + REGISTER_WINDOW + REGISTER_SKEW, now), REGISTER_WINDOW);
        assert_eq!(left_of(now + REGISTER_WINDOW + REGISTER_SKEW + 1, now), 0);
    }

    /// The install script and the sign-in page keep separate counters: five
    /// machines started with a stale key is a misconfigured deploy, and a shared
    /// counter would lock the operator out of the panel for the lockout window.
    #[tokio::test]
    async fn a_wrong_registration_key_does_not_lock_the_sign_in_page() {
        let app = std::sync::Arc::new(app());
        app.db.set_registration_window("the-key", Utc::now().timestamp() + 60).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer wrong".parse().unwrap());
        let peer: std::net::SocketAddr = "198.51.100.7:9000".parse().unwrap();

        // The attempt after the last permitted one answers 429 rather than 403.
        for _ in 0..5 {
            let refused =
                agent_register(State(app.clone()), ConnectInfo(peer), headers.clone(), "n".into()).await;
            assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        }
        assert!(app.registrations.locked(peer.ip()), "the register route counts its own failures");
        assert!(!app.throttle.locked(peer.ip()), "and the panel's sign-in page is not one of them");
    }

    #[test]
    fn per_node_reads_follow_the_public_flag_and_the_public_page_switch() {
        let app = app();
        let open = node(&app, "open", true);
        let hidden = node(&app, "hidden", false);

        assert!(readable(&app, false, open), "a published node is readable by anyone");
        assert!(!readable(&app, false, hidden), "a private node is not");
        assert!(!readable(&app, false, 9999), "an unknown id is not");
        assert!(readable(&app, true, hidden), "the panel sees a private node");

        // Switching the public page off closes even a published node.
        app.db.set("public_page", "off").unwrap();
        assert!(!readable(&app, false, open));
        assert!(readable(&app, true, open), "and never closes it for the panel");
    }

    /// The retention window is the ceiling for every caller: no width reads more
    /// than the week of minute rows, so wider windows need no separate bound for
    /// anonymous callers, and a window past what is kept would only draw
    /// history that is not there.
    #[tokio::test]
    async fn a_history_window_stops_at_the_retention_window() {
        let _serial = HISTORY_TESTS.lock().await;
        let app = std::sync::Arc::new(app());
        let id = node(&app, "n", true);
        let now = Utc::now().timestamp();
        // One sample per day for a month, so a row's presence identifies its
        // window. The minute of slack keeps day seven clear of the 168-hour cutoff:
        // exactly on the boundary, a second elapsing between these inserts and the
        // query below would drop it and leave the count one short.
        for day in 0..30 {
            app.db.insert_metric(id, now - day * 86_400 + 60, &json!({"cpu": 1.0})).unwrap();
        }
        let ask = |hours| {
            let query = format!("hours={hours}&series=metrics");
            let app = app.clone();
            async move {
                let answer = metrics(
                    State(app),
                    HeaderMap::new(),
                    Path(id),
                    Query(serde_urlencoded::from_str::<Window>(&query).unwrap()),
                )
                .await;
                axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap()
            }
        };
        let rows =
            |body: &[u8]| serde_json::from_slice::<Value>(body).unwrap()["metrics"].as_array().unwrap().len();
        let step = |body: &[u8]| serde_json::from_slice::<Value>(body).unwrap()["step"].clone();

        // Before the first rollup nothing is folded, and a window past the week
        // reads the newest week of minute rows rather than every one.
        app.db.set("retention_days", "30").unwrap();
        assert_eq!(rows(&ask(720).await), 8, "unfolded minute rows past the week are not read");
        app.db.roll_up(now, 90).unwrap();

        app.db.set("retention_days", "7").unwrap();
        let week = ask(168).await;
        assert_eq!(rows(&week), 8, "a week reaches back seven days");
        assert_eq!(step(&week), 420, "in seven-minute points, a week of minutes at the 1,440-point budget");
        assert_eq!(ask(2_160).await, week, "a window past the retention window is narrowed to it");

        // Past the week, from the hourly tier and the minute rows after it.
        app.db.set("retention_days", "30").unwrap();
        let month = ask(2_160).await;
        assert_eq!(rows(&month), 30, "a month reaches back thirty days");
        assert_eq!(step(&month), 3_600, "in whole hours, as no hourly row may straddle two points");
    }

    #[tokio::test]
    async fn changing_the_password_kills_other_sessions_but_not_the_caller() {
        let app = std::sync::Arc::new(app());
        let stale = random_token();
        app.db.create_session(&sha256(&stale), Utc::now().timestamp() + 3_600).unwrap();

        let body = Json(json!({"admin_password": "a-long-enough-password"}));
        let response = save_settings(Admin, axum::extract::State(app.clone()), HeaderMap::new(), body).await;

        assert!(!app.db.session_valid(&sha256(&stale)), "sessions must not outlive the old password");

        // The caller receives a replacement rather than being logged out by its
        // own password change.
        let cookie = response
            .headers()
            .get(axum::http::header::SET_COOKIE)
            .expect("a replacement session")
            .to_str()
            .unwrap();
        let token = cookie.split(';').next().unwrap().split('=').nth(1).unwrap();
        assert!(app.db.session_valid(&sha256(token)), "the replacement session must work");
    }

    /// The panel hides the delete button on the caller's own row, so the mark is
    /// all that prevents an admin from signing themselves out.
    #[tokio::test]
    async fn the_session_list_marks_the_caller_and_hides_expired_rows() {
        let app = std::sync::Arc::new(app());
        let (mine, theirs, stale) = (random_token(), random_token(), random_token());
        let now = Utc::now().timestamp();
        app.db.create_session(&sha256(&mine), now + 3_600).unwrap();
        app.db.create_session(&sha256(&theirs), now + 7_200).unwrap();
        app.db.create_session(&sha256(&stale), now - 1).unwrap();

        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, format!("monitor_session={mine}").parse().unwrap());
        let body = axum::body::to_bytes(
            sessions(Admin, axum::extract::State(app.clone()), headers).await.into_body(),
            usize::MAX,
        )
        .await
        .unwrap();
        let rows: Vec<Value> = serde_json::from_slice(&body).unwrap();

        assert_eq!(rows.len(), 2, "an expired session is not a session");
        assert_eq!(rows[0]["id"], sha256(&theirs), "newest first");
        assert_eq!(rows[0]["current"], false);
        assert_eq!(rows[1]["id"], sha256(&mine));
        assert_eq!(rows[1]["current"], true, "the caller's own row must be marked");
        assert_eq!(rows[1]["created_at"].as_i64().unwrap(), now + 3_600 - 14 * 86_400);

        delete_session(Admin, axum::extract::State(app.clone()), Path(sha256(&theirs))).await;
        assert!(!app.db.session_valid(&sha256(&theirs)), "the deleted device is signed out");
        assert!(app.db.session_valid(&sha256(&mine)), "and nobody else is");
    }

    #[tokio::test]
    async fn a_short_password_is_refused_and_changes_nothing() {
        let app = std::sync::Arc::new(app());
        let live = random_token();
        app.db.create_session(&sha256(&live), Utc::now().timestamp() + 3_600).unwrap();

        let body = Json(json!({"admin_password": "short"}));
        let response = save_settings(Admin, axum::extract::State(app.clone()), HeaderMap::new(), body).await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(app.db.get("admin_password_hash").is_none(), "the password must not have changed");
        assert!(app.db.session_valid(&sha256(&live)), "a rejected change must not log anyone out");
    }

    /// Housekeeping clamps whatever it finds, so an unparsable value is not an
    /// error downstream: it silently means the default, in a field still
    /// displaying what was entered.
    #[tokio::test]
    async fn a_retention_window_that_would_never_apply_is_refused() {
        let app = std::sync::Arc::new(app());
        let put = |v: &str| {
            save_settings(
                Admin,
                State(app.clone()),
                HeaderMap::new(),
                Json(json!({"retention_days": v.to_owned()})),
            )
        };
        for junk in ["", "abc", "0", "-1", "9999"] {
            assert_eq!(put(junk).await.status(), StatusCode::BAD_REQUEST, "{junk:?}");
        }
        assert!(app.db.get("retention_days").is_none(), "a refused window must not be stored");
        assert_eq!(put("7").await.status(), StatusCode::OK);
        assert_eq!(app.db.get("retention_days").as_deref(), Some("7"));
    }

    /// What `settings` returns must be what `save_settings` accepts. The panel
    /// echoes the whole form back and the write is all-or-nothing, so one key
    /// returned in a form the write refuses fails the entire page, naming a field
    /// that was never edited.
    #[tokio::test]
    async fn a_fresh_hub_answers_settings_that_it_will_take_back() {
        let app = std::sync::Arc::new(app());
        let Json(read) = settings(Admin, State(app.clone()), peer(), HeaderMap::new()).await;
        assert_eq!(read["retention_days"], "30", "the default belongs in the answer, not in each caller");
        assert_eq!(read["your_address"], "198.51.100.7");
        assert_eq!(
            read["notify_telegram_text"],
            crate::notify::DEFAULT_TEXT,
            "an unset template reads as its default"
        );
        assert_eq!(read["notify_webhook_body"], crate::notify::DEFAULT_BODY);
        assert_eq!(read["notify_login"], "on");

        // Exactly what the panel sends, on a hub where nothing was ever set.
        let echoed = json!({
            "site_name": read["site_name"],
            "retention_days": read["retention_days"],
            "github_proxy": read["github_proxy"],
            "public_page": "on",
            "notify_grace": read["notify_grace"],
            "notify_traffic": read["notify_traffic"],
            "notify_expiry": read["notify_expiry"],
            "notify_login": read["notify_login"],
            "notify_telegram_chat": read["notify_telegram_chat"],
            "notify_telegram_text": read["notify_telegram_text"],
            "notify_webhook_body": read["notify_webhook_body"],
        });
        assert_eq!(
            save_settings(Admin, State(app.clone()), HeaderMap::new(), Json(echoed)).await.status(),
            StatusCode::OK,
            "a fresh hub's own settings must survive a round trip"
        );
        assert_eq!(app.db.retention_days(), 30, "and the stored window is the one that was shown");
        let Json(again) = settings(Admin, State(app.clone()), peer(), HeaderMap::new()).await;
        for key in ["notify_telegram_text", "notify_webhook_body", "notify_login"] {
            assert_eq!(again[key], read[key], "{key} reads back as it was echoed");
        }
        // The echoed Telegram text is stored as following the default, so a
        // release that changes it reaches this hub; the webhook body, the format
        // a receiver parses, and an edited text are kept as sent.
        assert_eq!(app.db.get("notify_telegram_text").unwrap_or_default(), "");
        assert_eq!(app.db.get("notify_webhook_body").as_deref(), Some(crate::notify::DEFAULT_BODY));
        let edited = "{{title}}";
        let saved = save_settings(
            Admin,
            State(app.clone()),
            HeaderMap::new(),
            Json(json!({"notify_telegram_text": edited})),
        )
        .await;
        assert_eq!(saved.status(), StatusCode::OK);
        assert_eq!(app.db.get("notify_telegram_text").as_deref(), Some(edited));
    }

    /// The sign-in alert switch, saved as the panel saves it, reads back as
    /// stored either way.
    #[tokio::test]
    async fn the_sign_in_alert_switch_reads_back_as_saved() {
        let app = std::sync::Arc::new(app());
        for value in ["off", "on"] {
            let saved = save_settings(
                Admin,
                State(app.clone()),
                HeaderMap::new(),
                Json(json!({"notify_login": value})),
            )
            .await;
            assert_eq!(saved.status(), StatusCode::OK);
            let Json(read) = settings(Admin, State(app.clone()), peer(), HeaderMap::new()).await;
            assert_eq!(read["notify_login"], value);
        }
    }

    /// Each key's check, through the route that stores it: a refused value
    /// answers 400 and leaves the value stored before it in place. Internal
    /// state and unknown names are refused whatever their value.
    #[tokio::test]
    async fn each_setting_is_checked_before_it_is_stored() {
        use base64::Engine;
        let app = std::sync::Arc::new(app());
        let save = |key: &str, value: &str| {
            save_settings(Admin, State(app.clone()), HeaderMap::new(), Json(json!({ key: value })))
        };
        let png = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\n")
        );
        for (key, accepted, refused) in [
            ("theme", "default", "not-installed"),
            ("github_proxy", "https://mirror.example/", "http://mirror.example/"),
            ("favicon", png.as_str(), "data:image/png;base64,aGVsbG8="),
            ("touch_icon", png.as_str(), "data:text/html;base64,aGVsbG8="),
            ("origin_cdn_only", "on", "yes"),
        ] {
            assert_eq!(save(key, accepted).await.status(), StatusCode::OK, "{key}={accepted}");
            assert_eq!(save(key, refused).await.status(), StatusCode::BAD_REQUEST, "{key}={refused}");
            assert_eq!(app.db.get(key).as_deref(), Some(accepted), "{key}");
        }
        assert_eq!(save("favicon", "").await.status(), StatusCode::OK, "an empty icon clears it");
        assert_eq!(app.db.get("favicon").as_deref(), Some(""));

        assert_eq!(save("admin_password", "elevenchars").await.status(), StatusCode::BAD_REQUEST);
        assert!(app.db.get("admin_password_hash").is_none());
        assert_eq!(save("admin_password", "twelve-chars").await.status(), StatusCode::OK);
        assert!(app.db.get("admin_password_hash").is_some());

        assert_eq!(save("github_client_secret", "s3cret").await.status(), StatusCode::OK);
        assert_eq!(app.db.get("github_client_secret").as_deref(), Some("s3cret"));

        let issued = crate::db::ID_TABLES.map(|table| format!("{table}_id_issued"));
        let internal = [
            "register_key",
            "register_until",
            "admin_password_hash",
            "notify_expiry_sent",
            "theme_config:default",
            crate::auth::GITHUB_IDS,
            crate::auth::TOTP_SECRET,
            crate::auth::TOTP_RECOVERY,
            crate::auth::TOTP_LAST_STEP,
            crate::db::ROLLED,
            crate::notify::TRAFFIC_ALERTED,
            crate::notify::DIGEST_SENT,
            "no_such_key",
        ];
        for key in internal.iter().copied().chain(issued.iter().map(String::as_str)) {
            app.db.set(key, "kept").unwrap();
            assert_eq!(save(key, "changed").await.status(), StatusCode::BAD_REQUEST, "{key}");
            assert_eq!(app.db.get(key).as_deref(), Some("kept"), "{key}");
        }

        // Taking a name off the list also drops the account it was bound to.
        app.db.set_github_allowed("alice,bob").unwrap();
        app.db.set(crate::auth::GITHUB_IDS, "alice:1,bob:2").unwrap();
        assert_eq!(save("github_allowed_users", "bob").await.status(), StatusCode::OK);
        assert_eq!(app.db.get("github_allowed_users").as_deref(), Some("bob"));
        assert_eq!(app.db.get(crate::auth::GITHUB_IDS).as_deref(), Some("bob:2"));
    }

    #[tokio::test]
    async fn settings_never_hand_back_a_secret() {
        let app = app();
        app.db.set("github_client_secret", "super-secret").unwrap();
        app.db.set("oidc_client_secret", "oidc-super-secret").unwrap();
        app.db.set(crate::auth::TOTP_SECRET, "TOTPSECRETBASE32").unwrap();
        app.db.set("github_client_id", "public-id").unwrap();
        app.db.set("notify_telegram_token", "123:bot-secret").unwrap();
        app.db.set("notify_webhook_url", "https://hooks.example/url-secret").unwrap();
        app.db.set("notify_webhook_headers", "Authorization: header-secret").unwrap();

        let Json(body) =
            settings(Admin, axum::extract::State(std::sync::Arc::new(app)), peer(), HeaderMap::new()).await;
        assert_eq!(body["github_client_id"], "public-id");
        assert_eq!(body["github_secret_set"], true);
        assert_eq!(body["oidc_client_secret_set"], true);
        assert_eq!(body["notify_webhook_url_set"], true);
        assert!(body.get("github_client_secret").is_none());
        assert!(body.get("oidc_client_secret").is_none());
        for secret in [
            "super-secret",
            "oidc-super-secret",
            "TOTPSECRETBASE32",
            "bot-secret",
            "url-secret",
            "header-secret",
        ] {
            assert!(!body.to_string().contains(secret), "{secret}");
        }
    }

    /// What every error response is held to: text written for the reader passes
    /// as it is, and nothing else -- a library's error, axum's rejection wording
    /// -- reaches the body.
    #[tokio::test]
    async fn only_written_text_reaches_an_error_response() {
        let read = |r: Response| async move {
            let r = plain_errors(r).await;
            let body = axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap();
            String::from_utf8(body.to_vec()).unwrap()
        };
        let raw = || std::io::Error::other("/opt/monitor/data/themes/.staging-1: incomplete deflate stream");

        let internal = fail(raw());
        assert_eq!(internal.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(read(internal).await, INTERNAL);

        // The shown message, wherever it sits in the chain, and never its cause.
        let wrapped =
            anyhow::Error::from(raw()).context(crate::Shown("主题包损坏".into())).context("installing");
        let refused = fail(wrapped);
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(read(refused).await, "主题包损坏");

        let rejection =
            (StatusCode::UNPROCESSABLE_ENTITY, "Failed to deserialize the JSON body").into_response();
        assert_eq!(read(rejection).await, "请求格式不对");
        assert_eq!(read(StatusCode::UNAUTHORIZED.into_response()).await, "登录已失效，请重新登录");
        assert_eq!(read(StatusCode::NOT_FOUND.into_response()).await, "请求的内容不存在");
        assert_eq!(read(StatusCode::BAD_GATEWAY.into_response()).await, INTERNAL);
        assert_eq!(read(bad("请填写节点名称")).await, "请填写节点名称");
    }

    #[tokio::test]
    async fn origin_fallback_cors_batch_actions_latency_matrix_and_http_probes_work() {
        // 1. CSRF fallback when Sec-Fetch-Site is absent: Origin must match Host.
        let with_origin = |origin: &str, host: Option<&str>| {
            let mut h = HeaderMap::new();
            h.insert(header::ORIGIN, origin.parse().unwrap());
            if let Some(host) = host {
                h.insert(header::HOST, host.parse().unwrap());
            }
            h
        };
        assert!(cross_site_write(&Method::POST, &with_origin("null", Some("hub.example.com"))));
        assert!(cross_site_write(&Method::POST, &with_origin("https://evil.example.com", Some("hub.example.com"))));
        assert!(cross_site_write(&Method::POST, &with_origin("http://hub.example.com:9000", Some("hub.example.com:28080"))));
        assert!(!cross_site_write(&Method::POST, &with_origin("http://hub.example.com:28080", Some("hub.example.com:28080"))));
        assert!(!cross_site_write(&Method::POST, &with_origin("https://hub.example.com", Some("hub.example.com"))));

        // 2. Public CORS headers & HTTP probe + latency matrix.
        let _serial = HISTORY_TESTS.lock().await;
        let app = std::sync::Arc::new(app());
        let n1 = node(&app, "hk-1", true);
        let n2 = node(&app, "us-2", true);

        let bad_http = PingTask {
            name: "bad".into(),
            target: "ftp://example.com".into(),
            interval: 60,
            kind: "http".into(),
            ..Default::default()
        };
        assert_eq!(
            save_ping_task(Admin, State(app.clone()), Json(bad_http)).await.status(),
            StatusCode::BAD_REQUEST
        );

        let ok_http = PingTask {
            name: "API 健康".into(),
            target: "https://api.example.com/health".into(),
            interval: 60,
            kind: "http".into(),
            expect_code: 200,
            expect_keyword: "ok".into(),
            nodes: vec![n1],
            ..Default::default()
        };
        let saved = save_ping_task(Admin, State(app.clone()), Json(ok_http)).await;
        assert_eq!(saved.status(), StatusCode::OK);
        let tid = app.db.ping_tasks().unwrap()[0].id;
        app.db.insert_pings(n1, &[(tid, Utc::now().timestamp() - 10, 24)]).unwrap();

        let edited = PingTask {
            id: 0,
            name: "API 健康 v2".into(),
            target: "https://api.example.com/v2".into(),
            interval: 60,
            kind: "http".into(),
            expect_code: 204,
            expect_keyword: String::new(),
            nodes: vec![n1],
            ..Default::default()
        };
        assert_eq!(
            update_ping_task(Admin, State(app.clone()), Path(tid), Json(edited)).await.status(),
            StatusCode::OK
        );
        assert_eq!(app.db.ping_tasks().unwrap()[0].expect_code, 204);

        for res in [
            me(State(app.clone()), HeaderMap::new()).await,
            nodes(State(app.clone()), HeaderMap::new()).await,
            metrics(State(app.clone()), HeaderMap::new(), Path(n1), Query(Window { hours: 1, points: None, series: None })).await,
            latency_matrix(State(app.clone()), HeaderMap::new(), Query(MatrixWindow { hours: 24 })).await,
            theme_config(State(app.clone()), HeaderMap::new(), Path("default".into())).await,
        ] {
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        }

        // 3. POST /api/nodes/batch actions.
        let run_batch = |body: Value| {
            batch_nodes(Admin, State(app.clone()), Ok(Json(serde_json::from_value(body).unwrap())))
        };
        assert_eq!(
            run_batch(json!({"ids": [n1, n2], "action": "set_public", "public": false})).await.status(),
            StatusCode::OK
        );
        assert!(!app.db.node(n1).unwrap().unwrap().public);
        assert_eq!(
            run_batch(json!({"ids": [n1, n2], "action": "set_billing", "billing_cycle": "yearly", "currency": "cny"}))
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(app.db.node(n2).unwrap().unwrap().currency, "CNY");
        assert_eq!(app.db.node(n2).unwrap().unwrap().billing_cycle, "yearly");

        let del_res = run_batch(json!({"ids": [n1], "action": "delete"})).await;
        assert_eq!(del_res.status(), StatusCode::OK);
        assert!(app.db.node(n1).unwrap().is_none());
        assert!(app.db.node(n2).unwrap().is_some());
    }

    #[tokio::test]
    async fn v3_svg_badges_xss_escaping_icmp_probes_mute_batch_and_auth_flags_work() {
        let app = std::sync::Arc::new(app());
        let xss_name = r#"HK <script>alert("xss"&'1')</script>"#;
        let pub_id = node(&app, xss_name, true);
        let priv_id = node(&app, "priv-node", false);
        let _held = connect(&app, pub_id, full_report());

        // 1. Node & summary SVG badges strictly escape XML entities and hide private nodes
        let node_svg_res = badge_node(
            State(app.clone()),
            Path(format!("{pub_id}.svg")),
            Query(BadgeQuery { theme: Some("dark".into()), label: None }),
        )
        .await;
        assert_eq!(node_svg_res.status(), StatusCode::OK);
        assert_eq!(node_svg_res.headers()[header::CONTENT_TYPE], "image/svg+xml; charset=utf-8");
        assert_eq!(node_svg_res.headers()[header::CACHE_CONTROL], "public, max-age=15");
        assert_eq!(
            node_svg_res.headers()[header::CONTENT_SECURITY_POLICY],
            "default-src 'none'; style-src 'unsafe-inline'; sandbox"
        );
        let svg_body =
            String::from_utf8(axum::body::to_bytes(node_svg_res.into_body(), 16_384).await.unwrap().to_vec())
                .unwrap();
        assert!(!svg_body.contains("<script>"), "raw <script> must never appear in SVG: {svg_body}");
        assert!(svg_body.contains("&lt;script&gt;alert(&quot;xss&quot;&amp;&#39;1&#39;)&lt;/script&gt;"));
        assert!(svg_body.contains("在线"));

        // Private node returns 404
        let priv_svg = badge_node(
            State(app.clone()),
            Path(format!("{priv_id}.svg")),
            Query(BadgeQuery::default()),
        )
        .await;
        assert_eq!(priv_svg.status(), StatusCode::NOT_FOUND);

        // Summary badge escapes malicious ?label= query parameter
        let sum_res = badge_summary(
            State(app.clone()),
            Query(BadgeQuery {
                theme: Some("light".into()),
                label: Some(r#""><onload=alert(1)>"#.into()),
            }),
        )
        .await;
        assert_eq!(sum_res.status(), StatusCode::OK);
        let sum_svg =
            String::from_utf8(axum::body::to_bytes(sum_res.into_body(), 16_384).await.unwrap().to_vec())
                .unwrap();
        assert!(!sum_svg.contains("<onload="));
        assert!(sum_svg.contains("&quot;&gt;&lt;onload=alert(1)&gt;"));

        // 2. Batch set_mute marks maintenance window and badge shows 维护中
        let future_mute = Utc::now().timestamp() + 3600;
        let mute_res = batch_nodes(
            Admin,
            State(app.clone()),
            Ok(Json(
                serde_json::from_value(json!({
                    "ids": [pub_id],
                    "action": "set_mute",
                    "mute_until": future_mute
                }))
                .unwrap(),
            )),
        )
        .await;
        assert_eq!(mute_res.status(), StatusCode::OK);
        assert_eq!(app.db.node(pub_id).unwrap().unwrap().mute_until, future_mute);
        let muted_svg_res = badge_node(
            State(app.clone()),
            Path(format!("{pub_id}.svg")),
            Query(BadgeQuery::default()),
        )
        .await;
        let muted_svg = String::from_utf8(
            axum::body::to_bytes(muted_svg_res.into_body(), 16_384).await.unwrap().to_vec(),
        )
        .unwrap();
        assert!(muted_svg.contains("维护中"));

        // 3. ICMP target strips port and rejects private/loopback IPs
        for bad_icmp in ["127.0.0.1", "10.0.0.1:443", "::1", "localhost", "db.internal"] {
            let t = PingTask {
                name: "icmp-bad".into(),
                target: bad_icmp.into(),
                interval: 60,
                kind: "icmp".into(),
                ..Default::default()
            };
            assert_eq!(
                save_ping_task(Admin, State(app.clone()), Json(t)).await.status(),
                StatusCode::BAD_REQUEST,
                "{bad_icmp}"
            );
        }
        let ok_icmp = PingTask {
            name: "Cloudflare ICMP".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            kind: "icmp".into(),
            nodes: vec![pub_id],
            ..Default::default()
        };
        assert_eq!(save_ping_task(Admin, State(app.clone()), Json(ok_icmp)).await.status(), StatusCode::OK);
        assert_eq!(app.db.ping_tasks().unwrap()[0].target, "1.1.1.1");

        // 4. GET /api/me exposes totp_enabled, passkey_enabled, oidc_enabled, oidc_name
        app.db.set("oidc_name", "企业飞书 SSO").unwrap();
        app.db.set("oidc_issuer", "https://idp.example.com").unwrap();
        app.db.set("oidc_admin_subjects", "AdminSubject").unwrap();
        app.db.set("oidc_client_id", "cid").unwrap();
        app.db.set("oidc_client_secret", "csec").unwrap();
        let me_res = me(State(app.clone()), HeaderMap::new()).await;
        let me_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(me_res.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(me_json["totp_enabled"], false);
        assert_eq!(me_json["passkey_enabled"], false);
        assert_eq!(me_json["oidc_enabled"], true);
        assert_eq!(me_json["oidc_name"], "企业飞书 SSO");
    }

    #[tokio::test]
    async fn v4_delta_ws_status_pages_rss_scoped_api_keys_metrics_fleet_and_ed25519_ops_work() {
        use base64::Engine;
        use ring::signature::{Ed25519KeyPair, KeyPair};

        let _serial = HISTORY_TESTS.lock().await;
        let app = std::sync::Arc::new(app_with_site("https://hub.example.com"));
        let n1 = app
            .db
            .create_node(
                &Node {
                    name: "HK CN2".into(),
                    public: true,
                    group: "香港".into(),
                    price: 19.99,
                    currency: "USD".into(),
                    billing_cycle: "monthly".into(),
                    expires_at: Some("2027-06-01".into()),
                    remark: "private ssh port 22022".into(),
                    ..Default::default()
                },
                "tok-hk-1",
            )
            .unwrap();
        let n2 = node(&app, "Priv Node", false);
        app.db
            .save_facts(
                n1,
                &json!({"os": "Debian 12", "kernel": "6.6.0", "cpu_name": "EPYC 9654", "virt": "KVM"}),
                "198.51.100.10",
                "",
            )
            .unwrap();
        let _held = connect(&app, n1, full_report());

        // 1. Delta WebSocket state engine (`build_delta_frame`):
        let mut delta_state = DeltaState::default();
        let first_raw = build_delta_frame(&app, false, &mut delta_state);
        let first: Value = serde_json::from_str(&first_raw).unwrap();
        assert_eq!(first["type"], "snapshot");
        assert_eq!(first["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(first["incidents"], json!([]));

        // Unchanged tick -> empty upserts, no incidents key
        let quiet_raw = build_delta_frame(&app, false, &mut delta_state);
        let quiet: Value = serde_json::from_str(&quiet_raw).unwrap();
        assert_eq!(quiet["type"], "delta");
        assert!(quiet["upserts"].as_array().unwrap().is_empty());
        assert!(quiet.get("incidents").is_none());

        // Fast-only gauge change (`cpu` & `net_rx` change) -> `node` MUST be omitted!
        let mut fast_rep = full_report();
        fast_rep["cpu"] = json!(88.4);
        fast_rep["net_rx"] = json!(98_304);
        let _held2 = connect(&app, n1, fast_rep);
        let fast_delta: Value = serde_json::from_str(&build_delta_frame(&app, false, &mut delta_state)).unwrap();
        assert_eq!(fast_delta["upserts"].as_array().unwrap().len(), 1);
        assert_eq!(fast_delta["upserts"][0]["id"], n1);
        assert_eq!(fast_delta["upserts"][0]["fast"]["cpu"], 88.4);
        assert_eq!(fast_delta["upserts"][0]["fast"]["net_rx"], 98_304);
        assert!(
            fast_delta["upserts"][0].get("node").is_none(),
            "fast-only tick must omit full NodeView: {fast_delta}"
        );

        // Slow field change (`public_remark` updated) -> `node` MUST be included!
        let patch: NodePatch = serde_json::from_value(json!({"public_remark": "BGP 优化"})).unwrap();
        app.db.update_node(n1, &patch).unwrap();
        let slow_delta: Value = serde_json::from_str(&build_delta_frame(&app, false, &mut delta_state)).unwrap();
        assert_eq!(slow_delta["upserts"][0]["node"]["public_remark"], "BGP 优化");

        // 2. Curated Public Status Pages (`/s/{slug}`), Hardware Stripping & RSS 2.0:
        app.db.set("public_page", "off").unwrap();
        let create_sp = admin_create_status_page(
            Admin,
            State(app.clone()),
            Ok(Json(StatusPageBody {
                slug: "vip-hk".into(),
                title: "香港客户状态页 <VIP>".into(),
                subtitle: "核心线路实时健康".into(),
                logo_url: String::new(),
                custom_domain: String::new(),
                groups: "香港".into(),
                node_ids: vec![n1],
                show_hardware: false,
                show_matrix: true,
            })),
        )
        .await;
        assert_eq!(create_sp.status(), StatusCode::OK);

        let inc_res = admin_create_incident(
            Admin,
            State(app.clone()),
            Ok(Json(IncidentBody {
                title: "海底光缆维护 <APG>".into(),
                body: "预计持续 2 小时 & 自动切换备用路由".into(),
                message: String::new(),
                severity: "maintenance".into(),
                status: "scheduled".into(),
                page_slug: "vip-hk".into(),
                node_ids: vec![n1],
            })),
        )
        .await;
        assert_eq!(inc_res.status(), StatusCode::OK);

        // Accessible even when global `public_page == "off"`, and strips hardware & billing!
        let sp_res = public_status_page(State(app.clone()), Path("vip-hk".into())).await;
        assert_eq!(sp_res.status(), StatusCode::OK);
        let sp_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(sp_res.into_body(), 65_536).await.unwrap()).unwrap();
        assert_eq!(sp_json["page"]["slug"], "vip-hk");
        assert_eq!(sp_json["nodes"].as_array().unwrap().len(), 1);
        let sp_node = &sp_json["nodes"][0];
        assert_eq!(sp_node["price"], 0.0);
        assert_eq!(sp_node["currency"], "");
        assert_eq!(sp_node["billing_cycle"], "");
        assert_eq!(sp_node["expires_at"], Value::Null);
        assert_eq!(sp_node["expires_in"], Value::Null);
        assert_eq!(sp_node["cpu_name"], "");
        assert_eq!(sp_node["os"], "");
        assert_eq!(sp_node["kernel"], "");
        assert_eq!(sp_node["virt"], "");
        for stripped in ["containers", "containers_running", "containers_total", "disks", "gpus", "smart"] {
            assert!(sp_node["metrics"].get(stripped).is_none(), "{stripped} must be stripped");
        }
        assert!(sp_node["metrics"].get("routes").is_some());
        assert_eq!(sp_json["incidents"].as_array().unwrap().len(), 1);

        app.db.update_node(n1, &NodePatch { public: Some(false), ..Default::default() }).unwrap();
        let hidden = public_status_page(State(app.clone()), Path("vip-hk".into())).await;
        let hidden: Value = serde_json::from_slice(
            &axum::body::to_bytes(hidden.into_body(), 65_536).await.unwrap(),
        ).unwrap();
        assert_eq!(hidden["nodes"], json!([]), "explicit status page entries honor node privacy");
        app.db.update_node(n1, &NodePatch { public: Some(true), ..Default::default() }).unwrap();

        let rss_res = status_page_rss(State(app.clone()), HeaderMap::new(), Path("vip-hk".into())).await;
        assert_eq!(rss_res.status(), StatusCode::OK);
        assert_eq!(rss_res.headers()[header::CONTENT_TYPE], "application/rss+xml; charset=utf-8");
        let rss_xml =
            String::from_utf8(axum::body::to_bytes(rss_res.into_body(), 65_536).await.unwrap().to_vec())
                .unwrap();
        assert!(rss_xml.contains("<rss version=\"2.0\">"));
        assert!(rss_xml.contains("&lt;VIP&gt;") && rss_xml.contains("&lt;APG&gt;") && rss_xml.contains("&amp;"));
        assert!(!rss_xml.contains("<VIP>"));

        // 3. Scoped API Keys (`lp_...`), `/api/metrics` & `/api/v1/fleet`:
        let mk_key = |name: &str, scopes: &str| {
            let app = app.clone();
            let name = name.to_owned();
            let scopes = scopes.to_owned();
            async move {
                let res = create_api_key(
                    Admin,
                    State(app),
                    Ok(Json(CreateApiKeyBody { name, scopes })),
                )
                .await;
                assert_eq!(res.status(), StatusCode::OK);
                serde_json::from_slice::<Value>(&axum::body::to_bytes(res.into_body(), 4096).await.unwrap())
                    .unwrap()
            }
        };
        let prom_key = mk_key("Grafana", "metrics").await;
        let read_key = mk_key("Automation", "read").await;
        let widget_key = mk_key("Widget", "widget").await;
        let bearer_hdr = |tok: &str| {
            let mut h = HeaderMap::new();
            h.insert(header::AUTHORIZATION, format!("Bearer {tok}").parse().unwrap());
            h
        };

        let widget_headers = bearer_hdr(widget_key["key"].as_str().unwrap());
        let widget = widget_overview(State(app.clone()), widget_headers.clone()).await;
        assert_eq!(widget.status(), StatusCode::OK);
        let widget: Value = serde_json::from_slice(
            &axum::body::to_bytes(widget.into_body(), 4096).await.unwrap(),
        ).unwrap();
        assert!(widget["nodes"].as_array().unwrap().iter().any(|node| node["name"] == "HK CN2"));
        assert!(widget["nodes"][0].get("group").is_none());
        assert_eq!(fleet_overview(State(app.clone()), widget_headers).await.status(), StatusCode::UNAUTHORIZED);

        assert_eq!(prometheus_metrics(State(app.clone()), HeaderMap::new()).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            prometheus_metrics(State(app.clone()), bearer_hdr(read_key["key"].as_str().unwrap()))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let prom_ok =
            prometheus_metrics(State(app.clone()), bearer_hdr(prom_key["key"].as_str().unwrap())).await;
        assert_eq!(prom_ok.status(), StatusCode::OK);
        let prom_text =
            String::from_utf8(axum::body::to_bytes(prom_ok.into_body(), 65_536).await.unwrap().to_vec())
                .unwrap();
        assert!(prom_text.contains("rustprobe_hub_info{"));
        assert!(prom_text.contains("rustprobe_node_online{id=\"1\",name=\"HK CN2\""));
        assert!(prom_text.contains("rustprobe_node_oom_kills_total{"));
        assert!(prom_text.contains("rustprobe_node_service_up{"));

        assert_eq!(
            fleet_overview(State(app.clone()), bearer_hdr(prom_key["key"].as_str().unwrap()))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let fleet_ok =
            fleet_overview(State(app.clone()), bearer_hdr(read_key["key"].as_str().unwrap())).await;
        assert_eq!(fleet_ok.status(), StatusCode::OK);
        let fleet_body =
            String::from_utf8(axum::body::to_bytes(fleet_ok.into_body(), 65_536).await.unwrap().to_vec())
                .unwrap();
        assert!(!fleet_body.contains("tok-hk-1") && !fleet_body.contains("198.51.100.10") && !fleet_body.contains("22022"));
        let fleet_json: Value = serde_json::from_str(&fleet_body).unwrap();
        assert_eq!(fleet_json["summary"]["total"], 2);
        assert_eq!(fleet_json["summary"]["online"], 1);

        assert_eq!(
            delete_api_key(Admin, State(app.clone()), Path(read_key["id"].as_i64().unwrap())).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            fleet_overview(State(app.clone()), bearer_hdr(read_key["key"].as_str().unwrap()))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );

        // 4. Zero-Trust Ed25519 Signed Remote Ops (`exec_node_ops`):
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_hex = hex::encode(pair.public_key().as_ref());
        assert_eq!(
            save_settings(
                Admin,
                State(app.clone()),
                HeaderMap::new(),
                Json(json!({ "ops_pubkey": pub_hex, "digest_schedule": "daily", "digest_hour": "8" })),
            )
            .await
            .status(),
            StatusCode::OK
        );

        let (tx, _rx) = tokio::sync::mpsc::channel(1);
        let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
        let mut agent = crate::agent_ws::Agent::with_cmd(99, tx, cmd_tx);
        let identity = crate::agent_ws::OpsIdentity {
            node: "node-audience-fixture".into(),
            deployment: "deployment-audience-fixture".into(),
        };
        agent.ops_identity = Some(identity.clone());
        app.agents.write().unwrap().insert(n2, agent);

        let payload_json = json!({
            "v": 2,
            "req_id": "req-ops-001",
            "node": identity.node,
            "deployment": identity.deployment,
            "action": "inspect_top",
            "target": "",
            "exp": Utc::now().timestamp() + 60,
        })
        .to_string();
        let payload_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json.as_bytes());
        let sig = pair.sign(payload_json.as_bytes());
        let sig_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sig.as_ref());
        let pub_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());

        // Tampered signature is rejected before reaching agent
        let bad_ops = exec_node_ops(
            Admin,
            State(app.clone()),
            Path(n2),
            Ok(Json(OpsRequest {
                payload_b64: payload_b64.clone(),
                sig_b64: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([0u8; 64]),
                pubkey_b64: pub_b64.clone(),
            })),
        )
        .await;
        assert_eq!(bad_ops.status(), StatusCode::BAD_REQUEST);

        // Simulate agent replying on `ops_waiters` once it receives `ops_exec`
        let hub_for_agent = app.clone();
        tokio::spawn(async move {
            let outbound = cmd_rx.recv().await.expect("agent receives ops_exec");
            let rpc: Value = serde_json::from_str(&outbound).unwrap();
            assert_eq!(rpc["method"], "ops_exec");
            let waiter = crate::db::lock(&hub_for_agent.ops_waiters)
                .remove(&(n2, 99, "req-ops-001".to_owned()))
                .expect("registered waiter");
            let _ = waiter.send(crate::agent_ws::OpsReply {
                req_id: "req-ops-001".into(),
                status: "finished".into(),
                ok: true,
                error: String::new(),
                data: json!({"processes": [{"pid": 1, "name": "systemd", "cpu": 0.1, "mem": 4096}]}),
            });
        });

        let ok_ops = exec_node_ops(
            Admin,
            State(app.clone()),
            Path(n2),
            Ok(Json(OpsRequest {
                payload_b64,
                sig_b64,
                pubkey_b64: pub_b64,
            })),
        )
        .await;
        assert_eq!(ok_ops.status(), StatusCode::OK);
        let ops_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(ok_ops.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(ops_body["ok"], true);
        assert_eq!(ops_body["data"]["processes"][0]["name"], "systemd");
    }

    #[tokio::test]
    async fn v52_focus_probes_probe_meta_push_public_history_and_fx_rates() {
        let app = std::sync::Arc::new(app());
        let pub_id = app
            .db
            .create_node(&Node { name: "hk-pub".into(), public: true, ..Default::default() }, "tok-1")
            .unwrap();
        let priv_id = app
            .db
            .create_node(&Node { name: "hk-priv".into(), public: false, ..Default::default() }, "tok-2")
            .unwrap();

        // 1. save_ping_task validates `chain` length and control chars.
        let bad_chain = PingTask {
            name: "bad-chain".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            chain: "a\nb".into(),
            ..Default::default()
        };
        assert_eq!(
            save_ping_task(Admin, State(app.clone()), Json(bad_chain)).await.status(),
            StatusCode::BAD_REQUEST
        );
        let too_long_chain = PingTask {
            name: "long-chain".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            chain: "x".repeat(201),
            ..Default::default()
        };
        assert_eq!(
            save_ping_task(Admin, State(app.clone()), Json(too_long_chain)).await.status(),
            StatusCode::BAD_REQUEST
        );

        let good_task = PingTask {
            name: "Pinned Route".into(),
            target: "1.1.1.1:443".into(),
            interval: 30,
            nodes: vec![pub_id, priv_id],
            card_pin: true,
            chain: "  SZ -> HK -> SG  ".into(),
            ..Default::default()
        };
        let saved = save_ping_task(Admin, State(app.clone()), Json(good_task)).await;
        assert_eq!(saved.status(), StatusCode::OK);
        let saved_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(saved.into_body(), 8192).await.unwrap()).unwrap();
        let tid = saved_body["id"].as_i64().unwrap();
        assert_eq!(app.db.ping_tasks().unwrap()[0].chain, "SZ -> HK -> SG");

        let now = Utc::now().timestamp();
        app.db
            .insert_pings(pub_id, &[(tid, now - 60, 18), (tid, now - 30, -1), (tid, now - 10, 22)])
            .unwrap();

        // 2. metrics() includes `probe_meta` without leaking `target`.
        let m_res = metrics(
            State(app.clone()),
            HeaderMap::new(),
            Path(pub_id),
            Query(Window { hours: 1, points: None, series: None }),
        )
        .await;
        assert_eq!(m_res.status(), StatusCode::OK);
        let m_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(m_res.into_body(), 32_768).await.unwrap()).unwrap();
        let meta = &m_body["probe_meta"][&tid.to_string()];
        assert_eq!(meta["kind"], "tcp");
        assert_eq!(meta["chain"], "SZ -> HK -> SG");
        assert_eq!(meta["interval"], 30);
        assert_eq!(meta["card_pin"], true);
        assert!(meta.get("target").is_none());

        // 3. focus_probes() exposes only public nodes and never leaks `target`.
        let fp_res = focus_probes(
            State(app.clone()),
            HeaderMap::new(),
            Query(FocusProbesQuery { limit: 24 }),
        )
        .await;
        assert_eq!(fp_res.status(), StatusCode::OK);
        let fp_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(fp_res.into_body(), 32_768).await.unwrap()).unwrap();
        assert!(fp_body["probes"].get(priv_id.to_string()).is_none());
        assert_eq!(fp_body["probes"][&pub_id.to_string()]["latest_ms"], 22);
        assert_eq!(fp_body["probes"][&pub_id.to_string()]["chain"], "SZ -> HK -> SG");
        assert!(!fp_body.to_string().contains("1.1.1.1:443"));

        // 4. Push monitor create, update, heartbeat, public list, and history.
        let pm_create = create_push_monitor(
            Admin,
            State(app.clone()),
            Ok(Json(PushMonitorBody {
                name: "E2E Tunnel".into(),
                group_name: "Relay".into(),
                interval_secs: 60,
                grace_secs: 30,
                notify: true,
                public: false,
                node_id: Some(pub_id),
                chain: "GZ -> HK".into(),
                alert_after: 3,
            })),
        )
        .await;
        assert_eq!(pm_create.status(), StatusCode::OK);
        let pm_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(pm_create.into_body(), 8192).await.unwrap()).unwrap();
        let pm_id = pm_json["id"].as_i64().unwrap();
        let pm_tok = pm_json["token"].as_str().unwrap().to_owned();

        // While private, public history returns 404.
        let priv_hist = push_monitor_history(
            State(app.clone()),
            HeaderMap::new(),
            Path(pm_id),
            Query(PushHistoryQuery { hours: 24 }),
        )
        .await;
        assert_eq!(priv_hist.status(), StatusCode::NOT_FOUND);

        // PUT updates monitor to public=true and updates chain.
        let pm_upd = update_push_monitor(
            Admin,
            State(app.clone()),
            Path(pm_id),
            Ok(Json(PushMonitorBody {
                name: "E2E Tunnel".into(),
                group_name: "Relay".into(),
                interval_secs: 60,
                grace_secs: 30,
                notify: true,
                public: true,
                node_id: Some(pub_id),
                chain: "GZ -> HK -> JP".into(),
                alert_after: 3,
            })),
        )
        .await;
        assert_eq!(pm_upd.status(), StatusCode::OK);

        let hb = push_heartbeat(
            State(app.clone()),
            Path(pm_tok.clone()),
            Query(PushPingQuery { status: "ok".into(), ping: Some(48), msg: "ok".into(), node: String::new(), title: String::new() }),
        )
        .await;
        assert_eq!(hb.status(), StatusCode::OK);

        let pub_pms = public_push_monitors(State(app.clone()), HeaderMap::new()).await;
        assert_eq!(pub_pms.status(), StatusCode::OK);
        let pub_pms_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(pub_pms.into_body(), 32_768).await.unwrap()).unwrap();
        assert_eq!(pub_pms_body["monitors"].as_array().unwrap().len(), 1);
        assert_eq!(pub_pms_body["monitors"][0]["chain"], "GZ -> HK -> JP");
        assert!(!pub_pms_body.to_string().contains(&pm_tok));

        let pub_hist = push_monitor_history(
            State(app.clone()),
            HeaderMap::new(),
            Path(pm_id),
            Query(PushHistoryQuery { hours: 24 }),
        )
        .await;
        assert_eq!(pub_hist.status(), StatusCode::OK);
        let pub_hist_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(pub_hist.into_body(), 32_768).await.unwrap()).unwrap();
        assert_eq!(pub_hist_body["stats"]["latest_ms"], 48);
        assert!(!pub_hist_body.to_string().contains(&pm_tok));

        // 5. GET /api/rates returns all 6 currencies cleanly in fallback mode and honors SQLite cache.
        let fx_res = fx_rates(State(app.clone()), HeaderMap::new()).await;
        assert_eq!(fx_res.status(), StatusCode::OK);
        let fx_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(fx_res.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(fx_body["base"], "USD");
        assert_eq!(fx_body["source"], "fallback");
        for code in FX_CURRENCIES {
            assert!(
                fx_body["rates"][code].as_f64().is_some_and(|v| v > 0.0),
                "missing currency {code}"
            );
        }
    }

    #[test]
    fn cached_delta_reuses_snapshot_and_invalidate_evicts_hidden_node() {
        let app = app();
        let n1 = app
            .db
            .create_node(
                &Node { name: "hk-cached".into(), public: true, group: "亚太".into(), ..Default::default() },
                "tok-cached",
            )
            .unwrap();

        let mut pub_state = DeltaState::default();
        let snap1 = ensure_fresh_delta(&app, false);
        let snap2 = ensure_fresh_delta(&app, false);
        assert!(std::sync::Arc::ptr_eq(&snap1, &snap2), "public delta snapshot should be shared within TTL");

        let first: Value = serde_json::from_str(&build_cached_delta_frame(&app, false, &mut pub_state)).unwrap();
        assert_eq!(first["type"], "snapshot");
        assert_eq!(first["nodes"].as_array().unwrap().len(), 1);

        let quiet: Value = serde_json::from_str(&build_cached_delta_frame(&app, false, &mut pub_state)).unwrap();
        assert_eq!(quiet["type"], "delta");
        assert!(quiet["upserts"].as_array().unwrap().is_empty());

        // Scoped delta stream also shares cached snapshot within TTL
        let meta = db::SessionMeta {
            expires_at: Utc::now().timestamp() + 3600,
            user_id: 1,
            role: "viewer".into(),
            username: "ops".into(),
            allowed_groups: "亚太".into(),
        };
        let scoped1 = ensure_fresh_scoped_delta(&app, &meta);
        let scoped2 = ensure_fresh_scoped_delta(&app, &meta);
        assert!(std::sync::Arc::ptr_eq(&scoped1, &scoped2), "scoped delta snapshot should be shared within TTL");

        // Hiding the node and calling App::bust_snapshot bumps SNAPSHOT_GEN and evicts cached delta
        let gen_before = SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire);
        let hide_patch: NodePatch = serde_json::from_value(json!({"public": false})).unwrap();
        app.db.update_node(n1, &hide_patch).unwrap();
        app.bust_snapshot();
        assert!(SNAPSHOT_GEN.load(std::sync::atomic::Ordering::Acquire) > gen_before);

        let removed_msg: Value = serde_json::from_str(&build_cached_delta_frame(&app, false, &mut pub_state)).unwrap();
        assert_eq!(removed_msg["type"], "delta");
        assert_eq!(removed_msg["removed"], json!([n1]));
    }
}
