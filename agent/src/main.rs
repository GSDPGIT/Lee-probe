//! monitor-agent: reports a Linux, Windows, macOS, or FreeBSD host to a
//! Lee-probe hub over WebSocket.

mod cbor_wire;
mod collect;
mod homelab;
mod inspect;
mod ops;
mod path_exit;
mod path_probe;
mod probe;
#[cfg(windows)]
mod service_win;

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

// Shares the clock `tokio::time::timeout` and `sleep` read, so deadline
// arithmetic cannot drift from the timers enforcing it, and tests can advance
// it. Outside a paused runtime this is the monotonic clock.
use tokio::time::Instant;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{Sink, SinkExt, StreamExt};
use rustls::pki_types::{pem::PemObject, CertificateDer};
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::Connector;

use collect::{
    Collector, ContainerInfo, DiskMount, Facts, GpuInfo, Metrics, PveInfo, RouteInfo, ServiceStatus,
    SmartInfo, UnlockInfo, UpsInfo, ZfsPool,
};
use probe::{PingTask, HANDSHAKE_DEADLINE, MAX_PING_TASKS};

/// Standard host CA bundle locations across Unix/Linux distributions and macOS/FreeBSD.
#[cfg(unix)]
const SYSTEM_CA_BUNDLES: &[&str] = &[
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
    "/etc/ssl/cert.pem",
    "/usr/local/share/certs/ca-root-nss.crt",
];

struct Args {
    server: String,
    token: String,
    interval: u64,
    ifaces: collect::Ifaces,
    insecure: bool,
    allow_private_ping: bool,
    use_cbor: bool,
    admin_pubkey: Option<[u8; 32]>,
    ops_state_dir: Option<std::path::PathBuf>,
    ops_restart_allowlist: Vec<String>,
    path_config: Option<std::path::PathBuf>,
    #[cfg(windows)]
    service: bool,
}

fn usage() -> ! {
    eprintln!(
        "monitor-agent {}\n\n\
         Usage: monitor-agent (--server <url> --token <token> | --env-file <path>) [options]\n\n\
         Options:\n  \
           --server <url>        Hub base URL, e.g. https://hub.example.com\n  \
           --token <token>       Node token from the hub panel\n  \
           --env-file <path>     Load MONITOR_* settings from restricted file\n  \
           --admin-pubkey <key>  Pin 32-byte Ed25519 admin public key (hex/base64url)\n  \
           --interval <secs>     Report interval (default 1)\n  \
           --iface <list>        Count traffic on these interfaces alone, e.g.\n                        \
                                 eth1,pppoe-wan. `-name` removes an interface\n                        \
                                 from what would be counted. Full names only.\n  \
           --insecure            Allow plain ws:// to a remote hub; the token\n                        \
                                 travels in the clear. Only for a hub reached\n                        \
                                 at ip:port with no TLS in front.\n  \
           --allow-private-ping  Permit probing private/loopback/link-local IPs\n                        \
                                 (or set MONITOR_ALLOW_PRIVATE_PING=1).\n  \
           --no-cbor             Send UTF-8 JSON text frames instead of binary CBOR\n                        \
                                 (or set MONITOR_CBOR=0).\n",
        env!("CARGO_PKG_VERSION")
    );
    std::process::exit(2)
}

fn parse_env_file_map(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        let mut val = v.trim();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = &val[1..val.len() - 1];
        }
        map.insert(key.to_owned(), val.to_owned());
    }
    map
}

fn parse_bool_flag(val: &str) -> bool {
    matches!(val.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
}

fn parse_cbor_enabled(val: Option<&str>) -> bool {
    match val {
        Some(raw) => !matches!(raw.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no" | "off"),
        None => true,
    }
}

fn parse_args() -> Result<Args> {
    let mut server: Option<String> = None;
    let mut token: Option<String> = None;
    let mut interval: Option<u64> = None;
    let mut iface: Option<String> = None;
    let mut env_file: Option<String> = None;
    let mut admin_pubkey_raw: Option<String> = None;
    let mut insecure = false;
    let mut allow_private_ping = false;
    let mut no_cbor = false;
    #[cfg(windows)]
    let mut service = false;

    let mut it = std::env::args().skip(1).peekable();
    if it.peek().is_some_and(|arg| arg == "ops-identity") {
        it.next();
    }
    while let Some(arg) = it.next() {
        let mut value = || it.next().unwrap_or_else(|| usage());
        match arg.as_str() {
            "--server" => server = Some(value()),
            "--token" => token = Some(value()),
            "--env-file" => env_file = Some(value()),
            "--admin-pubkey" => admin_pubkey_raw = Some(value()),
            "--interval" => interval = Some(value().parse().unwrap_or_else(|_| usage())),
            "--iface" => iface = Some(value()),
            "--insecure" => insecure = true,
            "--allow-private-ping" => allow_private_ping = true,
            "--no-cbor" => no_cbor = true,
            #[cfg(windows)]
            "--service" => service = true,
            "-h" | "--help" => usage(),
            other => bail!("unknown argument: {other}"),
        }
    }

    let file_vars = match env_file {
        Some(path) => {
            let text = std::fs::read_to_string(&path)
                .with_context(|| format!("failed to read --env-file {path}"))?;
            parse_env_file_map(&text)
        }
        None => HashMap::new(),
    };
    let lookup = |key: &str| -> Option<String> {
        file_vars.get(key).cloned().or_else(|| std::env::var(key).ok()).filter(|s| !s.is_empty())
    };

    if !insecure {
        insecure = lookup("MONITOR_INSECURE").is_some_and(|v| parse_bool_flag(&v));
    }
    if !allow_private_ping {
        allow_private_ping = lookup("MONITOR_ALLOW_PRIVATE_PING").is_some_and(|v| parse_bool_flag(&v));
    }
    let interval = interval
        .or_else(|| lookup("MONITOR_INTERVAL").and_then(|v| v.trim().parse::<u64>().ok()))
        .unwrap_or(1);
    let server = server.or_else(|| lookup("MONITOR_SERVER")).unwrap_or_else(|| usage());
    let token = token.or_else(|| lookup("MONITOR_TOKEN")).unwrap_or_else(|| usage());
    let iface = iface.or_else(|| lookup("MONITOR_IFACE")).unwrap_or_default();
    let ifaces = collect::Ifaces::parse(&iface).map_err(anyhow::Error::msg)?;

    let use_cbor = !no_cbor && parse_cbor_enabled(lookup("MONITOR_CBOR").as_deref());

    let admin_pubkey = match admin_pubkey_raw.or_else(|| lookup("MONITOR_ADMIN_PUBKEY")) {
        Some(raw) if !raw.trim().is_empty() => {
            Some(ops::parse_admin_pubkey(&raw).map_err(anyhow::Error::msg)?)
        }
        _ => None,
    };

    Ok(Args {
        server,
        token,
        interval: interval.clamp(1, 3600),
        ifaces,
        insecure,
        allow_private_ping,
        use_cbor,
        admin_pubkey,
        ops_state_dir: lookup("MONITOR_OPS_STATE_DIR").map(std::path::PathBuf::from),
        path_config: lookup("MONITOR_PATH_CONFIG").map(std::path::PathBuf::from),
        ops_restart_allowlist: lookup("MONITOR_OPS_RESTART_ALLOWLIST")
            .map(|value| {
                value.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
            })
            .unwrap_or_default(),
        #[cfg(windows)]
        service,
    })
}

/// Builds and caches the shared `rustls::ClientConfig`, loading `SSL_CERT_FILE`
/// and host system CA bundles first (so enterprise / internal CAs verify) and
/// merging `webpki_roots::TLS_SERVER_ROOTS` across all platforms.
fn tls_config() -> Arc<rustls::ClientConfig> {
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    Arc::clone(CONFIG.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut root_store = rustls::RootCertStore::empty();

        if let Some(pem) =
            std::env::var("SSL_CERT_FILE").ok().filter(|p| !p.is_empty()).and_then(|p| std::fs::read(p).ok())
        {
            load_pem_roots(&mut root_store, &pem);
        }
        #[cfg(unix)]
        for path in SYSTEM_CA_BUNDLES {
            if std::fs::read(path).is_ok_and(|pem| load_pem_roots(&mut root_store, &pem) > 0) {
                break;
            }
        }
        merge_webpki_roots(&mut root_store);

        let cfg = rustls::ClientConfig::builder().with_root_certificates(root_store).with_no_client_auth();
        Arc::new(cfg)
    }))
}

fn load_pem_roots(root_store: &mut rustls::RootCertStore, pem: &[u8]) -> usize {
    let mut added = 0usize;
    for cert in CertificateDer::pem_slice_iter(pem).flatten() {
        if root_store.add(cert).is_ok() {
            added += 1;
        }
    }
    added
}

fn merge_webpki_roots(root_store: &mut rustls::RootCertStore) {
    for anchor in webpki_roots::TLS_SERVER_ROOTS {
        let duplicate = root_store.roots.iter().any(|r| {
            r.subject == anchor.subject && r.subject_public_key_info == anchor.subject_public_key_info
        });
        if !duplicate {
            root_store.roots.push(anchor.clone());
        }
    }
}

/// Slimmed WebSocket buffer configuration shared by `session()` and
/// `echo_once()`, replacing tungstenite's 128 KiB read/write defaults.
fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(4096)
        .max_write_buffer_size(16384)
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE))
}

fn ws_connector(is_tls: bool) -> Option<Connector> {
    if is_tls {
        Some(Connector::Rustls(tls_config()))
    } else {
        Some(Connector::Plain)
    }
}

/// `https://host/path` -> `wss://host/path/api/agent/ws`.
fn ws_url(server: &str, insecure: bool) -> Result<String> {
    let base = server.trim_end_matches('/');
    let scheme = if insecure { "ws" } else { "wss" };
    let (given, rest) = base.split_once("://").unwrap_or(("", base));
    let base = match given.to_ascii_lowercase().as_str() {
        "https" => format!("wss://{rest}"),
        "http" => format!("ws://{rest}"),
        ws @ ("wss" | "ws") => format!("{ws}://{rest}"),
        _ => format!("{scheme}://{base}"),
    };
    let authority = base.split("://").nth(1).unwrap_or("").split('/').next().unwrap_or("");
    if authority.contains('@') {
        bail!("server URL must not contain '@': the host is whatever follows it, not what precedes it");
    }
    if base.starts_with("ws://") && !insecure && !is_loopback(&base) {
        bail!(
            "refusing plaintext ws:// to a remote hub; the token would travel in the clear. \
             Pass --insecure if that hub really has no TLS"
        );
    }
    Ok(format!("{base}/api/agent/ws"))
}

fn is_loopback(url: &str) -> bool {
    let authority = url.split("://").nth(1).unwrap_or("").split('/').next().unwrap_or("");
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or(""),
        None => authority.split(':').next().unwrap_or(""),
    };
    host.parse::<IpAddr>().map_or(host == "localhost", |ip| ip.is_loopback())
}

#[derive(Deserialize)]
struct Rpc {
    method: String,
    #[serde(default)]
    params: serde_json::Value,
}

#[derive(Deserialize)]
struct TaskListEnvelope {
    tasks: Vec<PingTask>,
}

/// Accepts both v2/v3 `{"tasks": [...]}` and legacy `[...]` payloads.
fn parse_incoming_tasks(params: serde_json::Value) -> Option<Vec<PingTask>> {
    if params.is_array() {
        serde_json::from_value::<Vec<PingTask>>(params).ok()
    } else {
        serde_json::from_value::<TaskListEnvelope>(params).ok().map(|e| e.tasks)
    }
}

#[derive(Serialize)]
struct RpcOut<'a, T: Serialize> {
    method: &'a str,
    params: T,
}

fn notify<T: Serialize>(method: &str, params: T, use_cbor: bool) -> Result<Message> {
    let rpc = RpcOut { method, params };
    if use_cbor {
        if let Ok(val) = serde_json::to_value(&rpc) {
            if let Ok(bytes) = cbor_wire::encode(&val) {
                return Ok(Message::Binary(bytes.into()));
            }
        }
    }
    let json = serde_json::to_string(&rpc)?;
    Ok(Message::Text(json.into()))
}

#[derive(Deserialize)]
struct Capabilities {
    #[serde(default)]
    sticky: Vec<String>,
}

// Bit flags for `Sticky` fields, enabling O(1) per-tick omission without
// allocating `serde_json::Value` maps.
const BIT_BOOT_ID: u64 = 1 << 0;
const BIT_IFACE: u64 = 1 << 1;
const BIT_UPTIME: u64 = 1 << 2;
const BIT_CPU: u64 = 1 << 3;
const BIT_CPU_STEAL: u64 = 1 << 4;
const BIT_CPU_IOWAIT: u64 = 1 << 5;
const BIT_LOAD: u64 = 1 << 6;
const BIT_MEM_TOTAL: u64 = 1 << 7;
const BIT_MEM_USED: u64 = 1 << 8;
const BIT_MEM_CACHED: u64 = 1 << 9;
const BIT_SWAP_TOTAL: u64 = 1 << 10;
const BIT_SWAP_USED: u64 = 1 << 11;
const BIT_DISK_TOTAL: u64 = 1 << 12;
const BIT_DISK_USED: u64 = 1 << 13;
const BIT_DISK_READ: u64 = 1 << 14;
const BIT_DISK_WRITE: u64 = 1 << 15;
const BIT_DISKS: u64 = 1 << 16;
const BIT_NET_RX_TOTAL: u64 = 1 << 17;
const BIT_NET_TX_TOTAL: u64 = 1 << 18;
const BIT_NET_RX: u64 = 1 << 19;
const BIT_NET_TX: u64 = 1 << 20;
const BIT_TCP: u64 = 1 << 21;
const BIT_UDP: u64 = 1 << 22;
const BIT_PROCS: u64 = 1 << 23;
const BIT_TEMP: u64 = 1 << 24;
const BIT_CONTAINERS_RUNNING: u64 = 1 << 25;
const BIT_CONTAINERS_TOTAL: u64 = 1 << 26;
const BIT_CONTAINERS: u64 = 1 << 27;
const BIT_GPUS: u64 = 1 << 28;
const BIT_SMART: u64 = 1 << 29;
const BIT_OOM_KILLS: u64 = 1 << 30;
const BIT_ROUTES: u64 = 1 << 31;
const BIT_SERVICES: u64 = 1 << 32;
const BIT_UNLOCKS: u64 = 1 << 33;
const BIT_PVE: u64 = 1 << 34;
const BIT_SSH_FAILED: u64 = 1 << 35;
const BIT_UPS: u64 = 1 << 36;
const BIT_ZFS: u64 = 1 << 37;

fn sticky_bit(key: &str) -> u64 {
    match key {
        "boot_id" => BIT_BOOT_ID,
        "iface" => BIT_IFACE,
        "uptime" => BIT_UPTIME,
        "cpu" => BIT_CPU,
        "cpu_steal" => BIT_CPU_STEAL,
        "cpu_iowait" => BIT_CPU_IOWAIT,
        "load" => BIT_LOAD,
        "mem_total" => BIT_MEM_TOTAL,
        "mem_used" => BIT_MEM_USED,
        "mem_cached" => BIT_MEM_CACHED,
        "swap_total" => BIT_SWAP_TOTAL,
        "swap_used" => BIT_SWAP_USED,
        "disk_total" => BIT_DISK_TOTAL,
        "disk_used" => BIT_DISK_USED,
        "disk_read" => BIT_DISK_READ,
        "disk_write" => BIT_DISK_WRITE,
        "disks" => BIT_DISKS,
        "net_rx_total" => BIT_NET_RX_TOTAL,
        "net_tx_total" => BIT_NET_TX_TOTAL,
        "net_rx" => BIT_NET_RX,
        "net_tx" => BIT_NET_TX,
        "tcp" => BIT_TCP,
        "udp" => BIT_UDP,
        "procs" => BIT_PROCS,
        "temp" => BIT_TEMP,
        "containers_running" => BIT_CONTAINERS_RUNNING,
        "containers_total" => BIT_CONTAINERS_TOTAL,
        "containers" => BIT_CONTAINERS,
        "gpus" => BIT_GPUS,
        "smart" => BIT_SMART,
        "oom_kills" => BIT_OOM_KILLS,
        "routes" => BIT_ROUTES,
        "services" => BIT_SERVICES,
        "unlocks" => BIT_UNLOCKS,
        "pve" => BIT_PVE,
        "ssh_failed" => BIT_SSH_FAILED,
        "ups" => BIT_UPS,
        "zfs" => BIT_ZFS,
        _ => 0,
    }
}

#[derive(Default)]
struct StickySnapshot {
    boot_id: String,
    iface: String,
    uptime: u64,
    cpu: f64,
    cpu_steal: f64,
    cpu_iowait: f64,
    load: [f64; 3],
    mem_total: u64,
    mem_used: u64,
    mem_cached: u64,
    swap_total: u64,
    swap_used: u64,
    disk_total: u64,
    disk_used: u64,
    disk_read: u64,
    disk_write: u64,
    disks: Vec<DiskMount>,
    net_rx_total: u64,
    net_tx_total: u64,
    net_rx: u64,
    net_tx: u64,
    tcp: u32,
    udp: u32,
    procs: u32,
    temp: f64,
    containers_running: u64,
    containers_total: u64,
    containers: Vec<ContainerInfo>,
    gpus: Vec<GpuInfo>,
    smart: Vec<SmartInfo>,
    oom_kills: u64,
    routes: Vec<RouteInfo>,
    services: Vec<ServiceStatus>,
    unlocks: Vec<UnlockInfo>,
    pve: Option<PveInfo>,
    ssh_failed: u64,
    ups: Option<UpsInfo>,
    zfs: Vec<ZfsPool>,
}

#[derive(Serialize)]
struct ReportView<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    boot_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    iface: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    uptime: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_steal: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_iowait: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    load: Option<[f64; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mem_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mem_used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mem_cached: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    swap_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    swap_used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_read: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_write: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disks: Option<&'a [DiskMount]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_rx_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_tx_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_rx: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_tx: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tcp: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    udp: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    procs: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temp: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    containers_running: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    containers_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    containers: Option<&'a [ContainerInfo]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpus: Option<&'a [GpuInfo]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    smart: Option<&'a [SmartInfo]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    oom_kills: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    routes: Option<&'a [RouteInfo]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    services: Option<&'a [ServiceStatus]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unlocks: Option<&'a [UnlockInfo]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pve: Option<&'a PveInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ssh_failed: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ssh_status: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ups: Option<&'a UpsInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    zfs: Option<&'a [ZfsPool]>,
}

/// Tracks hub-declared sticky report fields with a bitmask and typed snapshot,
/// serializing `ReportView` straight into a reusable byte buffer in one pass.
#[derive(Default)]
struct Sticky {
    mask: u64,
    sent: u64,
    prev: StickySnapshot,
}

impl Sticky {
    fn new(keys: Vec<String>) -> Self {
        let mask = keys.iter().fold(0u64, |acc, k| acc | sticky_bit(k));
        Sticky { mask, sent: 0, prev: StickySnapshot::default() }
    }

    fn encode_report(&mut self, m: &Metrics, buf: &mut Vec<u8>, use_cbor: bool) -> Result<Message> {
        let mask = self.mask;
        let sent = &mut self.sent;
        let p = &mut self.prev;

        let view = ReportView {
            boot_id: take_str(mask, sent, BIT_BOOT_ID, &mut p.boot_id, &m.boot_id),
            iface: take_str(mask, sent, BIT_IFACE, &mut p.iface, &m.iface),
            uptime: take_copy(mask, sent, BIT_UPTIME, &mut p.uptime, m.uptime),
            cpu: take_copy(mask, sent, BIT_CPU, &mut p.cpu, collect::round2(m.cpu)),
            cpu_steal: m
                .cpu_steal
                .and_then(|v| take_copy(mask, sent, BIT_CPU_STEAL, &mut p.cpu_steal, collect::round2(v))),
            cpu_iowait: m
                .cpu_iowait
                .and_then(|v| take_copy(mask, sent, BIT_CPU_IOWAIT, &mut p.cpu_iowait, collect::round2(v))),
            load: take_copy(mask, sent, BIT_LOAD, &mut p.load, m.load.map(collect::round2)),
            mem_total: take_copy(mask, sent, BIT_MEM_TOTAL, &mut p.mem_total, m.mem_total),
            mem_used: take_copy(mask, sent, BIT_MEM_USED, &mut p.mem_used, m.mem_used),
            mem_cached: m
                .mem_cached
                .and_then(|v| take_copy(mask, sent, BIT_MEM_CACHED, &mut p.mem_cached, v)),
            swap_total: take_copy(mask, sent, BIT_SWAP_TOTAL, &mut p.swap_total, m.swap_total),
            swap_used: take_copy(mask, sent, BIT_SWAP_USED, &mut p.swap_used, m.swap_used),
            disk_total: take_copy(mask, sent, BIT_DISK_TOTAL, &mut p.disk_total, m.disk_total),
            disk_used: take_copy(mask, sent, BIT_DISK_USED, &mut p.disk_used, m.disk_used),
            disk_read: m.disk_read.and_then(|v| take_copy(mask, sent, BIT_DISK_READ, &mut p.disk_read, v)),
            disk_write: m
                .disk_write
                .and_then(|v| take_copy(mask, sent, BIT_DISK_WRITE, &mut p.disk_write, v)),
            disks: take_slice(mask, sent, BIT_DISKS, &mut p.disks, &m.disks),
            net_rx_total: take_copy(mask, sent, BIT_NET_RX_TOTAL, &mut p.net_rx_total, m.net_rx_total),
            net_tx_total: take_copy(mask, sent, BIT_NET_TX_TOTAL, &mut p.net_tx_total, m.net_tx_total),
            net_rx: take_copy(mask, sent, BIT_NET_RX, &mut p.net_rx, m.net_rx),
            net_tx: take_copy(mask, sent, BIT_NET_TX, &mut p.net_tx, m.net_tx),
            tcp: take_copy(mask, sent, BIT_TCP, &mut p.tcp, m.tcp),
            udp: take_copy(mask, sent, BIT_UDP, &mut p.udp, m.udp),
            procs: take_copy(mask, sent, BIT_PROCS, &mut p.procs, m.procs),
            temp: m.temp.and_then(|v| take_copy(mask, sent, BIT_TEMP, &mut p.temp, collect::round2(v))),
            containers_running: m
                .containers_running
                .and_then(|v| take_copy(mask, sent, BIT_CONTAINERS_RUNNING, &mut p.containers_running, v)),
            containers_total: m
                .containers_total
                .and_then(|v| take_copy(mask, sent, BIT_CONTAINERS_TOTAL, &mut p.containers_total, v)),
            containers: take_slice(mask, sent, BIT_CONTAINERS, &mut p.containers, &m.containers),
            gpus: take_slice(mask, sent, BIT_GPUS, &mut p.gpus, &m.gpus),
            smart: take_slice(mask, sent, BIT_SMART, &mut p.smart, &m.smart),
            oom_kills: m.oom_kills.and_then(|v| take_copy(mask, sent, BIT_OOM_KILLS, &mut p.oom_kills, v)),
            routes: take_slice(mask, sent, BIT_ROUTES, &mut p.routes, &m.routes),
            services: take_slice(mask, sent, BIT_SERVICES, &mut p.services, &m.services),
            unlocks: take_slice(mask, sent, BIT_UNLOCKS, &mut p.unlocks, &m.unlocks),
            pve: take_opt_ref(mask, sent, BIT_PVE, &mut p.pve, m.pve.as_ref()),
            ssh_failed: m
                .ssh_failed
                .filter(|&n| n > 0)
                .and_then(|v| take_copy(mask, sent, BIT_SSH_FAILED, &mut p.ssh_failed, v)),
            ssh_status: m.ssh_status,
            ups: take_opt_ref(mask, sent, BIT_UPS, &mut p.ups, m.ups.as_ref()),
            zfs: take_slice(mask, sent, BIT_ZFS, &mut p.zfs, &m.zfs),
        };

        let rpc = RpcOut { method: "report", params: view };
        if use_cbor {
            if let Ok(val) = serde_json::to_value(&rpc) {
                buf.clear();
                if cbor_wire::encode_into(&val, buf).is_ok() {
                    return Ok(Message::Binary(buf.clone().into()));
                }
            }
        }

        buf.clear();
        serde_json::to_writer(&mut *buf, &rpc)?;
        let text = std::str::from_utf8(buf).context("report utf8")?;
        Ok(Message::Text(text.into()))
    }
}

fn take_copy<T: Copy + PartialEq>(mask: u64, sent: &mut u64, bit: u64, slot: &mut T, val: T) -> Option<T> {
    if mask & bit == 0 {
        return Some(val);
    }
    if *sent & bit != 0 && *slot == val {
        return None;
    }
    *slot = val;
    *sent |= bit;
    Some(val)
}

fn take_str<'a>(mask: u64, sent: &mut u64, bit: u64, slot: &mut String, val: &'a str) -> Option<&'a str> {
    if mask & bit == 0 {
        return Some(val);
    }
    if *sent & bit != 0 && slot == val {
        return None;
    }
    slot.clear();
    slot.push_str(val);
    *sent |= bit;
    Some(val)
}

fn take_slice<'a, T: Clone + PartialEq>(
    mask: u64,
    sent: &mut u64,
    bit: u64,
    slot: &mut Vec<T>,
    val: &'a [T],
) -> Option<&'a [T]> {
    if val.is_empty() {
        return None;
    }
    if mask & bit == 0 {
        return Some(val);
    }
    if *sent & bit != 0 && slot.as_slice() == val {
        return None;
    }
    slot.clear();
    slot.extend_from_slice(val);
    *sent |= bit;
    Some(val)
}

fn take_opt_ref<'a, T: Clone + PartialEq>(
    mask: u64,
    sent: &mut u64,
    bit: u64,
    slot: &mut Option<T>,
    val: Option<&'a T>,
) -> Option<&'a T> {
    let v = val?;
    if mask & bit == 0 {
        return Some(v);
    }
    if *sent & bit != 0 && slot.as_ref() == Some(v) {
        return None;
    }
    *slot = Some(v.clone());
    *sent |= bit;
    Some(v)
}

async fn send(
    ws: &mut (impl Sink<Message, Error = WsError> + Unpin),
    m: Message,
    budget: Duration,
) -> Result<()> {
    tokio::time::timeout(budget, ws.send(m))
        .await
        .map_err(|_| anyhow!("write stalled for {}s", budget.as_secs()))?
        .context("write")
}

fn causes(e: &anyhow::Error) -> String {
    let mut line = String::new();
    for cause in e.chain().map(ToString::to_string) {
        if line.ends_with(&cause) {
            continue;
        }
        if !line.is_empty() {
            line.push_str(": ");
        }
        line.push_str(&cause);
    }
    line
}

fn remaining(last_frame: Instant) -> Duration {
    HUB_SILENCE.saturating_sub(last_frame.elapsed())
}

fn main() -> Result<()> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let cli: Vec<_> = std::env::args().skip(1).collect();
    match cli.first().map(String::as_str) {
        Some("ops-keygen") => {
            anyhow::ensure!(cli.len() == 2, "usage: monitor-agent ops-keygen <new-key.pem>");
            return ops::generate_signing_key(std::path::Path::new(&cli[1]));
        }
        Some("ops-sign") => {
            anyhow::ensure!(
                (4..=5).contains(&cli.len()),
                "usage: monitor-agent ops-sign <key.pem> <trusted-node-identity.json> <action> [target]"
            );
            return ops::sign_operation(
                std::path::Path::new(&cli[1]),
                std::path::Path::new(&cli[2]),
                &cli[3],
                cli.get(4).map_or("", String::as_str),
            );
        }
        _ => {}
    }
    let args = parse_args()?;
    let url = ws_url(&args.server, args.insecure)?;
    if cli.first().is_some_and(|arg| arg == "ops-identity") {
        let dir = args.ops_state_dir.as_deref().context("set MONITOR_OPS_STATE_DIR")?;
        let installation = ops::installation_id(dir, false)
            .context("run the Agent once before exporting its operations identity")?;
        let identity = ops::OpsIdentity::new(&args.token, &url, &installation);
        println!("{}", serde_json::to_string(&identity)?);
        return Ok(());
    }

    #[cfg(windows)]
    if args.service {
        return service_win::run_as_windows_service(move |stop_rx| {
            if let Ok(rt) =
                tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(4).build()
            {
                if let Err(err) = rt.block_on(run(args, url, stop_rx)) {
                    eprintln!("Windows Agent stopped: {err:#}");
                }
                rt.shutdown_timeout(Duration::from_secs(3));
            }
        });
    }

    let (_stop_tx, stop_rx) = watch::channel(false);
    // Cap blocking threads so slow DNS `getaddrinfo` lookups cannot spawn
    // dozens of OS threads with multi-megabyte stacks on tiny VPS nodes.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(4)
        .build()
        .context("tokio runtime")?;

    runtime.block_on(run(args, url, stop_rx))
}

async fn run(args: Args, url: String, mut stop_rx: watch::Receiver<bool>) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        let mounts = std::fs::read_to_string("/proc/self/mounts").unwrap_or_default();
        match std::fs::read_to_string("/proc/1/mounts") {
            Ok(host) => {
                for mount in collect::hidden_mounts(&host, &mounts) {
                    eprintln!("{mount} is not visible to this service and is not counted toward disk totals");
                }
            }
            Err(_) => {
                for mount in collect::shadowed_mounts(&mounts) {
                    eprintln!("{mount} is covered by another mount and is not counted toward disk totals");
                }
            }
        }
        for (mount, e) in collect::unreadable_mounts(&mounts) {
            eprintln!("{mount} cannot be read ({e}) and is not counted toward disk totals");
        }
    }

    let path_service = path_service(&args, &url).await;
    let collector = Arc::new(std::sync::Mutex::new(Collector::new(args.ifaces)));
    #[cfg(windows)]
    {
        let deadline = Instant::now() + Duration::from_millis(500);
        while !collector.lock().unwrap_or_else(|e| e.into_inner()).disk_metrics_ready()
            && Instant::now() < deadline
            && !*stop_rx.borrow()
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    let counted = collector.lock().unwrap_or_else(|e| e.into_inner()).counted_ifaces();
    eprintln!(
        "counting traffic on: {}",
        if counted.is_empty() { "none".to_owned() } else { counted.join(" ") }
    );
    let identity = if args.admin_pubkey.is_some() {
        args.ops_state_dir.as_deref().and_then(|dir| match ops::installation_id(dir, true) {
            Ok(installation) => Some(ops::OpsIdentity::new(&args.token, &url, &installation)),
            Err(err) => {
                eprintln!("signed operations unavailable: {err:#}");
                None
            }
        })
    } else {
        None
    };
    let identity =
        identity.unwrap_or_else(|| ops::OpsIdentity { node: String::new(), deployment: String::new() });
    let ssh_state = homelab::new_shared_homelab(args.ops_state_dir.as_deref());
    let ops_verifier = Arc::new(ops::OpsVerifier::new(
        args.admin_pubkey,
        identity.clone(),
        args.ops_state_dir,
        args.ops_restart_allowlist,
    ));
    let ops_slots = Arc::new(tokio::sync::Semaphore::new(1));
    let mut wait = 0u64;

    loop {
        if *stop_rx.borrow() {
            break Ok(());
        }
        let mut connected = None;
        let session_res = session(
            &url,
            &args.token,
            &collector,
            (&ops_verifier, &identity, &ops_slots, &ssh_state),
            path_service.as_ref().map(|service| &service.node),
            args.interval,
            args.allow_private_ping,
            args.use_cbor,
            &mut connected,
            &mut stop_rx,
        )
        .await;
        if *stop_rx.borrow() {
            break Ok(());
        }
        if let Err(e) = session_res {
            eprintln!("session ended: {}", causes(&e));
        }
        wait = reconnect_wait(wait, connected.map_or(Duration::ZERO, |t: Instant| t.elapsed()));
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    break Ok(());
                }
            }
        }
    }
}

async fn path_service(args: &Args, url: &str) -> Option<path_probe::Service> {
    let default = args
        .ops_state_dir
        .as_deref()
        .and_then(std::path::Path::parent)
        .map(|dir| dir.join("path-probe.json"));
    let path = args.path_config.as_deref().or(default.as_deref())?;
    if args.path_config.is_none() && !path.exists() {
        return None;
    }
    let trusted_hub = url.parse::<tokio_tungstenite::tungstenite::http::Uri>().is_ok_and(|uri| {
        uri.scheme_str() == Some("wss")
            || uri.host().is_some_and(|host| {
                host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
            })
    });
    if !trusted_hub {
        eprintln!("path probing disabled: use a TLS Hub or a local loopback Hub");
        return None;
    }
    match path_probe::open(path, args.path_config.is_none()).await {
        Ok(service) => service,
        Err(error) => {
            eprintln!("path probing disabled: {error:#}");
            None
        }
    }
}

fn reconnect_wait(previous: u64, lasted: Duration) -> u64 {
    if lasted >= Duration::from_secs(30) {
        1
    } else {
        (previous * 2).clamp(1, 60)
    }
}

const CONNECT_DEADLINE: Duration = Duration::from_secs(120);
const DIAL_FALLBACK: Duration = Duration::from_secs(5);
const MAX_MESSAGE: usize = 64 * 1024;
const HUB_SILENCE: Duration = Duration::from_secs(90);
const FACTS_RECHECK: Duration = Duration::from_secs(60);

#[derive(Serialize)]
struct FirstHello<'a> {
    #[serde(flatten)]
    facts: &'a Facts,
    mem_total: u64,
    swap_total: u64,
    disk_total: u64,
}

#[derive(Clone)]
struct ProbeContext {
    tx: mpsc::Sender<Message>,
    reply_method: &'static str,
    allow_private: bool,
    use_cbor: bool,
    tls_cfg: Arc<rustls::ClientConfig>,
}

/// One connection: handshake, then report until the socket closes.
#[allow(clippy::too_many_arguments)]
async fn session(
    url: &str,
    token: &str,
    collector: &Arc<std::sync::Mutex<Collector>>,
    ops_context: (
        &Arc<ops::OpsVerifier>,
        &ops::OpsIdentity,
        &Arc<tokio::sync::Semaphore>,
        &homelab::SharedHomelab,
    ),
    path_node: Option<&Arc<path_probe::Node>>,
    interval: u64,
    allow_private_ping: bool,
    use_cbor: bool,
    connected: &mut Option<Instant>,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let request = authorized(url, token)?;
    let uri = request.uri();
    let is_tls = uri.scheme_str() == Some("wss");
    let host = uri
        .host()
        .context("server URL has no host")?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    let port = uri.port_u16().unwrap_or(if is_tls { 443 } else { 80 });
    let base_path = uri
        .path()
        .strip_suffix("/api/agent/ws")
        .unwrap_or("")
        .trim_end_matches('/')
        .to_owned();
    let (restart_tx, mut restart_rx) = mpsc::channel::<()>(1);

    let c = Arc::clone(collector);
    let mut facts = tokio::task::spawn_blocking(move || c.lock().unwrap_or_else(|e| e.into_inner()).facts())
        .await
        .context("facts collection failed")?;
    let behind_nat = facts.ipv4.parse().is_ok_and(|ip| !collect::is_public(ip));
    let connect = async {
        let stream = dial(&host, port, behind_nat).await?;
        let peer = stream.peer_addr()?;
        let (ws, _) = tokio_tungstenite::client_async_tls_with_config(
            request,
            stream,
            Some(ws_config()),
            ws_connector(is_tls),
        )
        .await
        .context("handshake")?;
        anyhow::Ok((ws, peer))
    };
    let (mut ws, peer) = tokio::select! {
        result = tokio::time::timeout(CONNECT_DEADLINE, connect) => {
            result.map_err(|_| anyhow!("no connection after {}s", CONNECT_DEADLINE.as_secs()))??
        }
        _ = stop_rx.changed() => return Ok(()),
    };
    eprintln!("connected to {peer}");
    *connected = Some(Instant::now());

    let mut glimpse_handle: Option<tokio::task::JoinHandle<()>> = None;
    let spawn_glimpse = |slot: &mut Option<tokio::task::JoinHandle<()>>, f: &Facts| {
        if let Some(v6) = glimpse_family(peer.is_ipv6(), &f.ipv4, &f.ipv6) {
            if let Some(prev) = slot.take() {
                prev.abort();
            }
            *slot = Some(tokio::spawn(glimpse(url.to_owned(), token.to_owned(), host.clone(), port, v6)));
        }
    };
    spawn_glimpse(&mut glimpse_handle, &facts);

    let mut last_frame = Instant::now();

    let c = Arc::clone(collector);
    let caps = tokio::task::spawn_blocking(move || c.lock().unwrap_or_else(|e| e.into_inner()).capacities())
        .await
        .context("capacity collection failed")?;
    let hello =
        FirstHello { facts: &facts, mem_total: caps[0].1, swap_total: caps[1].1, disk_total: caps[2].1 };
    send(&mut ws, notify("hello", &hello, use_cbor)?, remaining(last_frame)).await?;
    let (ops_verifier, ops_identity, ops_slots, homelab_state) = ops_context;
    ops_verifier.mark_connected();
    if ops_verifier.available() {
        send(&mut ws, notify("ops_identity", ops_identity, use_cbor)?, remaining(last_frame)).await?;
    }

    if let Some(node) = path_node {
        send(&mut ws, notify("path_capability", node.capability(), use_cbor)?, remaining(last_frame)).await?;
    }

    let (result_tx, mut result_rx) = mpsc::channel::<Message>(64);
    let mut path_job = tokio::task::JoinSet::<()>::new();
    let mut ping_tasks: Vec<(PingTask, &'static str, tokio::task::JoinHandle<()>)> = Vec::new();
    let mut inspector_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    let inspector_state = inspect::new_shared_inspector();
    let mut homelab_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    let mut next_ssh_send = Instant::now();
    let mut last_node_cfg: Option<inspect::NodeConfig> = None;
    let mut sticky = Sticky::default();
    let mut report_buf = Vec::with_capacity(512);
    let shared_tls = tls_config();

    let c = Arc::clone(collector);
    if let Err(e) = tokio::task::spawn_blocking(move || c.lock().unwrap_or_else(|e| e.into_inner()).collect()).await {
        eprintln!("initial metrics baseline collection failed: {e}");
    }
    let mut collect_failures = 0u8;
    let mut ticker =
        tokio::time::interval_at(Instant::now() + Duration::from_secs(1), Duration::from_secs(interval));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut recheck = tokio::time::interval_at(Instant::now() + FACTS_RECHECK, FACTS_RECHECK);
    recheck.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    let result = loop {
        tokio::select! {
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    let _ = tokio::time::timeout(Duration::from_secs(2), ws.close(None)).await;
                    break Ok(());
                }
            }
            _ = ticker.tick() => {
                let c = Arc::clone(collector);
                let mut metrics = match tokio::task::spawn_blocking(move || {
                    c.lock().unwrap_or_else(|e| e.into_inner()).collect()
                })
                .await
                {
                    Ok(m) => {
                        collect_failures = 0;
                        m
                    }
                    Err(e) => {
                        collect_failures = collect_failures.saturating_add(1);
                        eprintln!("metrics collection task failed ({collect_failures}/3): {e}");
                        if collect_failures >= 3 {
                            break Err(anyhow!("metrics collection failed 3 times consecutively: {e}"));
                        }
                        continue;
                    }
                };
                let snap = inspect::read_snapshot(&inspector_state);
                metrics.services = snap.services;
                metrics.routes = snap.routes;
                metrics.unlocks = snap.unlocks;
                if let Some(cfg) = &last_node_cfg {
                    let hl = homelab::take_snapshot(homelab_state);
                    if cfg.enable_homelab {
                        metrics.pve = hl.pve;
                        metrics.ups = hl.ups;
                        metrics.zfs = hl.zfs;
                    }
                    if cfg.enable_ssh_audit {
                        metrics.ssh_failed = hl.ssh_failed;
                        metrics.ssh_status = hl.ssh_status;
                        if Instant::now() >= next_ssh_send {
                            if let Some(event) = homelab::pending_ssh_event(homelab_state) {
                                if let Err(e) = send(&mut ws, notify("ssh_event", event, use_cbor)?, remaining(last_frame)).await {
                                    break Err(e);
                                }
                                next_ssh_send = Instant::now() + Duration::from_secs(15);
                            }
                        }
                    }
                }
                let msg = sticky.encode_report(&metrics, &mut report_buf, use_cbor)?;
                if let Err(e) = send(&mut ws, msg, remaining(last_frame)).await { break Err(e); }
            }
            _ = recheck.tick() => {
                let c = Arc::clone(collector);
                let fresh = match tokio::task::spawn_blocking(move || {
                    c.lock().unwrap_or_else(|e| e.into_inner()).facts()
                })
                .await
                {
                    Ok(f) => f,
                    Err(e) => {
                        eprintln!("facts recheck task failed: {e}");
                        continue;
                    }
                };
                if fresh == facts {
                    continue;
                }
                if (&fresh.ipv4, &fresh.ipv6) != (&facts.ipv4, &facts.ipv6) {
                    spawn_glimpse(&mut glimpse_handle, &fresh);
                }
                let hello = notify("hello", &fresh, use_cbor)?;
                if let Err(e) = send(&mut ws, hello, remaining(last_frame)).await { break Err(e); }
                facts = fresh;
            }
            _ = tokio::time::sleep(remaining(last_frame)) => {
                break Err(anyhow!("no frame from the hub in {}s", HUB_SILENCE.as_secs()));
            }
            Some(_) = path_job.join_next() => {}
            Some(msg) = result_rx.recv() => {
                if let Err(e) = send(&mut ws, msg, remaining(last_frame)).await { break Err(e); }
            }
            Some(()) = restart_rx.recv() => {
                // Drain any pending ops_result frame and close WS cleanly before exiting for service restart.
                while let Ok(msg) = result_rx.try_recv() {
                    let _ = send(&mut ws, msg, Duration::from_secs(3)).await;
                }
                let _ = tokio::time::timeout(Duration::from_secs(2), ws.close(None)).await;
                std::process::exit(0);
            }
            incoming = ws.next() => {
                last_frame = Instant::now();
                let inbound_rpc = match incoming {
                    Some(Ok(Message::Text(text))) => serde_json::from_str::<Rpc>(&text).ok(),
                    Some(Ok(Message::Binary(bin))) => {
                        cbor_wire::decode(&bin).ok().and_then(|v| serde_json::from_value::<Rpc>(v).ok())
                    }
                    Some(Ok(_)) => None,
                    Some(Err(e)) => break Err(e.into()),
                    None => break Ok(()),
                };
                if let Some(rpc) = inbound_rpc {
                    if rpc.method == "tasks" || rpc.method == "ping.tasks" {
                        let reply_method = if rpc.method == "tasks" { "ping" } else { "ping.result" };
                        if let Some(tasks) = parse_incoming_tasks(rpc.params) {
                            let ctx = ProbeContext {
                                tx: result_tx.clone(),
                                reply_method,
                                allow_private: allow_private_ping,
                                use_cbor,
                                tls_cfg: Arc::clone(&shared_tls),
                            };
                            respawn_ping_tasks(&mut ping_tasks, tasks, &ctx);
                        }
                    } else if rpc.method == "capabilities" {
                        if let Ok(caps) = serde_json::from_value::<Capabilities>(rpc.params) {
                            sticky = Sticky::new(caps.sticky);
                        }
                    } else if rpc.method == "node_config" {
                        let revision = rpc.params.get("revision").and_then(serde_json::Value::as_str).map(str::to_owned);
                        if let Ok(cfg) = serde_json::from_value::<inspect::NodeConfig>(rpc.params) {
                            if last_node_cfg.as_ref() != Some(&cfg) {
                                let enable_ssh = cfg.enable_ssh_audit;
                                let enable_hl = cfg.enable_homelab;
                                let lab_changed = last_node_cfg.as_ref().is_none_or(|previous|
                                    [previous.enable_ssh_audit, previous.enable_homelab] != [enable_ssh, enable_hl]);
                                last_node_cfg = Some(cfg.clone());
                                inspect::respawn_inspector(
                                    &mut inspector_handles,
                                    cfg,
                                    &inspector_state,
                                    &shared_tls,
                                    false,
                                );
                                if lab_changed {
                                    homelab::respawn_homelab(
                                        &mut homelab_handles,
                                        enable_ssh,
                                        enable_hl,
                                        homelab_state,
                                    );
                                }
                            }
                            if let Some(revision) = revision {
                                let ack = serde_json::json!({"revision": revision});
                                if let Err(e) = send(&mut ws, notify("node_config_ack", ack, use_cbor)?, remaining(last_frame)).await {
                                    break Err(e);
                                }
                            }
                        }
                    } else if rpc.method == "ssh_event_ack" {
                        if let Some(id) = rpc.params.get("id").and_then(serde_json::Value::as_str) {
                            homelab::acknowledge_ssh_event(homelab_state, id);
                            next_ssh_send = Instant::now();
                        }
                    } else if rpc.method == "path_probe" {
                        if let (Some(node), Ok(command)) = (
                            path_node, serde_json::from_value::<path_probe::Command>(rpc.params),
                        ) {
                            if !path_probe::valid_id(&command.id) {
                                continue;
                            }
                            while path_job.try_join_next().is_some() {}
                            if path_job.is_empty() {
                                let node = Arc::clone(node);
                                let tx = result_tx.clone();
                                path_job.spawn(async move {
                                    let result = node.measure(&command).await;
                                    let report = path_probe::Report { id: command.id, result };
                                    if let Ok(frame) = notify("path_result", report, use_cbor) {
                                        let _ = tx.send(frame).await;
                                    }
                                });
                            } else {
                                let report = path_probe::Report { id: command.id, result: path_probe::Measurement::busy() };
                                if let Err(e) = send(&mut ws, notify("path_result", report, use_cbor)?, remaining(last_frame)).await {
                                    break Err(e);
                                }
                            }
                        }
                    } else if rpc.method == "reprobe" {
                        if let Some(cfg) = last_node_cfg.clone() {
                            if cfg.enable_route_check || cfg.enable_unlock_check {
                                inspect::respawn_inspector(
                                    &mut inspector_handles,
                                    cfg,
                                    &inspector_state,
                                    &shared_tls,
                                    true,
                                );
                            }
                        }
                    } else if rpc.method == "ops_exec" {
                        if let Ok(params) = serde_json::from_value::<ops::OpsExecParams>(rpc.params) {
                            if let Ok(permit) = Arc::clone(ops_slots).try_acquire_owned() {
                                let verifier = Arc::clone(ops_verifier);
                                let replies = result_tx.clone();
                                let upgrade_ctx = ops::UpgradeContext {
                                    host: host.clone(),
                                    port,
                                    is_tls,
                                    base_path: base_path.clone(),
                                    tls_cfg: Arc::clone(&shared_tls),
                                };
                                let restart_sig = restart_tx.clone();
                                tokio::spawn(async move {
                                    let (reply, should_restart) = ops::handle_ops_exec_with_upgrade(
                                        &verifier,
                                        params,
                                        Some(&upgrade_ctx),
                                    )
                                    .await;
                                    drop(permit);
                                    if let Ok(msg) = notify("ops_result", &reply, use_cbor) {
                                        let _ = replies.send(msg).await;
                                    }
                                    if should_restart {
                                        let _ = restart_sig.send(()).await;
                                    }
                                });
                            } else if let Ok(msg) = notify("ops_result", ops::busy_result(&params), use_cbor) {
                                if let Err(e) = send(&mut ws, msg, remaining(last_frame)).await {
                                    break Err(e);
                                }
                            }
                        }
                    }
                }
            }
        }
    };

    if let Some(handle) = glimpse_handle {
        handle.abort();
    }
    for (_, _, handle) in ping_tasks {
        handle.abort();
    }
    for handle in inspector_handles {
        handle.abort();
    }
    for handle in homelab_handles {
        handle.abort();
    }
    result
}

fn authorized(url: &str, token: &str) -> Result<tokio_tungstenite::tungstenite::handshake::client::Request> {
    let mut request = url.into_client_request()?;
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().context("token is not header-safe")?);
    Ok(request)
}

fn glimpse_family(session_v6: bool, ipv4: &str, ipv6: &str) -> Option<bool> {
    let held = if session_v6 { ipv4 } else { ipv6 };
    held.parse::<IpAddr>().is_ok_and(|ip| !collect::is_public(ip)).then_some(!session_v6)
}

const GLIMPSE_DEADLINE: Duration = Duration::from_secs(15);
const GLIMPSE_TRIES: u32 = 3;
const GLIMPSE_RETRY: Duration = Duration::from_secs(30);

enum Glimpse {
    Done,
    Refused(u16),
}

fn echo_url(session: &str) -> Result<String> {
    let base = session.strip_suffix("/ws").context("server URL is not a session route")?;
    Ok(format!("{base}/echo"))
}

async fn glimpse(url: String, token: String, host: String, port: u16, v6: bool) {
    let family = if v6 { "IPv6" } else { "IPv4" };
    for attempt in 1..=GLIMPSE_TRIES {
        match tokio::time::timeout(GLIMPSE_DEADLINE, echo_once(&url, &token, &host, port, v6)).await {
            Ok(Ok(Glimpse::Done)) => return,
            Ok(Ok(Glimpse::Refused(status))) => {
                eprintln!(
                    "the hub answered {status} on its echo route over {family}; its exit there is not recorded"
                );
                return;
            }
            Ok(Err(e)) => eprintln!("the hub could not be reached over {family}: {}", causes(&e)),
            Err(_) => eprintln!("the hub could not be reached over {family}: no answer"),
        }
        if attempt < GLIMPSE_TRIES {
            tokio::time::sleep(GLIMPSE_RETRY).await;
        }
    }
}

async fn echo_once(url: &str, token: &str, host: &str, port: u16, v6: bool) -> Result<Glimpse> {
    let addrs: Vec<SocketAddr> = if let Ok(ip) = host.parse::<IpAddr>() {
        if ip.is_ipv6() == v6 {
            vec![SocketAddr::new(ip, port)]
        } else {
            Vec::new()
        }
    } else {
        tokio::net::lookup_host((host, port))
            .await
            .with_context(|| format!("resolve {host}"))?
            .filter(|a| a.is_ipv6() == v6)
            .collect()
    };
    if addrs.is_empty() {
        return Ok(Glimpse::Done);
    }
    let stream = connect_first(&addrs).await?;
    let request = authorized(&echo_url(url)?, token)?;
    let is_tls = request.uri().scheme_str() == Some("wss");
    match tokio_tungstenite::client_async_tls_with_config(
        request,
        stream,
        Some(ws_config()),
        ws_connector(is_tls),
    )
    .await
    {
        Ok(_) => Ok(Glimpse::Done),
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            Ok(Glimpse::Refused(response.status().as_u16()))
        }
        Err(e) => Err(anyhow::Error::new(e).context("handshake")),
    }
}

async fn dial(host: &str, port: u16, prefer_v4: bool) -> Result<TcpStream> {
    let mut addrs: Vec<SocketAddr> = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        tokio::net::lookup_host((host, port)).await.with_context(|| format!("resolve {host}"))?.collect()
    };
    if prefer_v4 {
        addrs.sort_by_key(|a| !a.is_ipv4());
    }
    connect_first(&addrs).await.context("connect")
}

async fn connect_first(addrs: &[SocketAddr]) -> Result<TcpStream> {
    let mut failures = Vec::new();
    for (i, addr) in addrs.iter().enumerate() {
        let attempt = TcpStream::connect(addr);
        let result = if i + 1 < addrs.len() {
            tokio::time::timeout(DIAL_FALLBACK, attempt)
                .await
                .unwrap_or_else(|_| Err(std::io::ErrorKind::TimedOut.into()))
        } else {
            attempt.await
        };
        match result {
            Ok(stream) => return Ok(stream),
            Err(e) => failures.push(format!("{addr}: {e}")),
        }
    }
    if failures.is_empty() {
        bail!("no address");
    }
    bail!("{}", failures.join("; "))
}

fn respawn_ping_tasks(
    running: &mut Vec<(PingTask, &'static str, tokio::task::JoinHandle<()>)>,
    mut wanted: Vec<PingTask>,
    ctx: &ProbeContext,
) {
    if wanted.len() > MAX_PING_TASKS {
        eprintln!("hub asked for {} ping tasks, running {MAX_PING_TASKS}", wanted.len());
        wanted.truncate(MAX_PING_TASKS);
    }
    running.retain(|(task, method, handle)| {
        let keep = *method == ctx.reply_method && wanted.contains(task);
        if !keep {
            handle.abort();
        }
        keep
    });
    for task in wanted {
        if running.iter().any(|(t, _, _)| t.id == task.id) {
            continue;
        }
        let spawned = task.clone();
        let task_ctx = ctx.clone();
        let handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(spawned.interval.clamp(5, 3600)));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut said = false;
            let mut jitter = probe::JitterEstimator::default();
            loop {
                ticker.tick().await;
                let Some(mut outcome) =
                    probe::execute_probe(&spawned, task_ctx.allow_private, &task_ctx.tls_cfg).await
                else {
                    if !std::mem::replace(&mut said, true) {
                        eprintln!(
                            "{}: name resolution runs past {}ms, so these rounds report no sample \
                             rather than a loss",
                            spawned.target,
                            HANDSHAKE_DEADLINE.as_millis()
                        );
                    }
                    continue;
                };
                outcome.jitter_ms = jitter.update(outcome.latency_ms);
                let Ok(msg) = notify(task_ctx.reply_method, &outcome, task_ctx.use_cbor) else {
                    continue;
                };
                if task_ctx.tx.send(msg).await.is_err() {
                    return;
                }
            }
        });
        running.push((task, ctx.reply_method, handle));
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use probe::{handshake, tcp_ping};

    #[test]
    fn a_hub_restart_costs_a_second_while_an_unreachable_one_still_backs_off() {
        let mut wait = 0;
        let climb: Vec<u64> = (0..8)
            .map(|_| {
                wait = reconnect_wait(wait, Duration::ZERO);
                wait
            })
            .collect();
        assert_eq!(climb, [1, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(reconnect_wait(60, Duration::from_secs(3600)), 1);
        assert_eq!(reconnect_wait(4, Duration::from_secs(29)), 8);
    }

    #[test]
    fn a_second_connection_is_wanted_only_for_a_private_address_in_the_other_family() {
        assert_eq!(glimpse_family(false, "10.0.0.5", "fd00::5"), Some(true));
        assert_eq!(glimpse_family(false, "1.1.1.1", "fd42::1"), Some(true));
        assert_eq!(glimpse_family(false, "10.0.0.5", "2001:db8::5"), Some(true));
        assert_eq!(glimpse_family(false, "10.0.0.5", ""), None);
        assert_eq!(glimpse_family(true, "10.0.0.5", "2606:4700:4700::1111"), Some(false));
        assert_eq!(glimpse_family(true, "1.1.1.1", "2001:db8::5"), None);
        assert_eq!(glimpse_family(true, "", "2001:db8::5"), None);
    }

    #[test]
    fn the_echo_route_sits_beside_the_session_route() {
        let session = ws_url("https://hub.example.com/", false).unwrap();
        assert_eq!(echo_url(&session).unwrap(), "wss://hub.example.com/api/agent/echo");
        assert!(echo_url("wss://hub.example.com/other").is_err());
    }

    #[test]
    fn ws_url_upgrades_scheme_and_refuses_plaintext_to_remote() {
        assert_eq!(ws_url("https://hub.example.com/", false).unwrap(), "wss://hub.example.com/api/agent/ws");
        assert_eq!(ws_url("http://127.0.0.1:28080", false).unwrap(), "ws://127.0.0.1:28080/api/agent/ws");
        assert!(ws_url("hub.example.com", false).unwrap().starts_with("wss://"));
        assert!(ws_url("http://hub.example.com", false).is_err());
        assert_eq!(ws_url("http://[::1]:28080", false).unwrap(), "ws://[::1]:28080/api/agent/ws");
        assert_eq!(ws_url("http://localhost:28080", false).unwrap(), "ws://localhost:28080/api/agent/ws");
        assert!(ws_url("http://127.attacker.example/", false).is_err());
        assert!(ws_url("http://[::ffff:127.0.0.1]:28080", false).is_err());
        assert!(ws_url("http://127.0.0.1:28080@evil.example.com/", false).is_err());
        assert!(ws_url("http://127.0.0.1:28080@evil.example.com/", true).is_err());
        assert!(ws_url("https://hub.example.com@evil.example.com/", false).is_err());
        assert!(!ws_url("https://hub.example.com", false).unwrap().contains("token"));
        assert_eq!(ws_url("ws://127.0.0.1:1", false).unwrap(), "ws://127.0.0.1:1/api/agent/ws");
        assert_eq!(ws_url("wss://hub.example.com", false).unwrap(), "wss://hub.example.com/api/agent/ws");
        assert_eq!(ws_url("HTTPS://hub.example.com", false).unwrap(), "wss://hub.example.com/api/agent/ws");
        assert!(ws_url("HTTP://hub.example.com", false).is_err());
    }

    #[test]
    fn insecure_allows_plaintext_to_a_remote_hub_and_stops_upgrading_bare_hosts() {
        assert_eq!(
            ws_url("http://203.0.113.10:28080", true).unwrap(),
            "ws://203.0.113.10:28080/api/agent/ws"
        );
        assert_eq!(ws_url("203.0.113.10:28080", true).unwrap(), "ws://203.0.113.10:28080/api/agent/ws");
        assert_eq!(ws_url("https://hub.example.com", true).unwrap(), "wss://hub.example.com/api/agent/ws");
    }

    #[tokio::test]
    async fn tcp_ping_measures_success_and_reports_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { while listener.accept().await.is_ok() {} });
        assert!(tcp_ping(&addr.to_string(), true).await.unwrap() >= 0);
        assert_eq!(tcp_ping("127.0.0.1:1", true).await, Some(-1));
        assert_eq!(tcp_ping("127.0.0.1:99999", true).await, Some(-1));

        let dead: SocketAddr = "127.0.0.1:1".parse().unwrap();
        assert!(handshake([dead, addr].into_iter()).await >= 0);
        assert_eq!(handshake([dead, dead].into_iter()).await, -1);
        assert_eq!(handshake([dead, dead, dead, addr].into_iter()).await, -1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_black_holed_address_gives_way_to_the_next_within_the_fallback() {
        // Linux `listen(0)` + 1 queued SYN silently drops subsequent SYNs, letting us
        // deterministically test the `DIAL_FALLBACK` timer; XNU (`macos`) rewrites
        // `listen(0)` to `SOMAXCONN`, and Windows returns `WSAECONNREFUSED`, so non-Linux
        // platforms verify fallback across `127.0.0.1:1` -> `live`.
        #[cfg(target_os = "linux")]
        let (_hole, _queued, dead) = {
            let hole = tokio::net::TcpSocket::new_v4().unwrap();
            hole.bind("127.0.0.1:0".parse().unwrap()).unwrap();
            let hole = hole.listen(0).unwrap();
            let dead = hole.local_addr().unwrap();
            let queued = std::net::TcpStream::connect(dead);
            (hole, queued, dead)
        };
        #[cfg(not(target_os = "linux"))]
        let dead: SocketAddr = "127.0.0.1:1".parse().unwrap();

        let live = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let live = live.local_addr().unwrap();

        let started = Instant::now();
        let stream = connect_first(&[dead, live]).await.unwrap();
        assert_eq!(stream.peer_addr().unwrap(), live);
        #[cfg(target_os = "linux")]
        {
            assert_eq!(started.elapsed(), DIAL_FALLBACK);
            let e = connect_first(&[dead, "127.0.0.1:1".parse().unwrap()]).await.unwrap_err().to_string();
            assert!(e.contains("timed out") && e.contains("refused"), "{e}");
            let alone = tokio::time::timeout(DIAL_FALLBACK * 2, connect_first(&[dead])).await;
            assert!(alone.is_err());
        }
        #[cfg(not(target_os = "linux"))]
        let _ = started;
    }

    #[tokio::test]
    async fn a_host_behind_nat_dials_the_hubs_v4_first() {
        let v4 = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = v4.local_addr().unwrap().port();
        let Ok(_v6) = std::net::TcpListener::bind(("::1", port)) else {
            return eprintln!("skipped: no IPv6 loopback");
        };
        if !dial("localhost", port, false).await.unwrap().peer_addr().unwrap().is_ipv6() {
            return eprintln!("skipped: the resolver lists 127.0.0.1 first");
        }
        assert!(dial("localhost", port, true).await.unwrap().peer_addr().unwrap().is_ipv4());
        assert!(dial("::1", port, true).await.unwrap().peer_addr().unwrap().is_ipv6());
    }

    #[test]
    fn the_handshake_deadline_stays_under_the_kernels_syn_timer() {
        assert!(HANDSHAKE_DEADLINE < Duration::from_secs(1));
    }

    #[test]
    fn the_agent_gives_up_on_a_silent_hub_before_the_hub_gives_up_on_it() {
        assert!(HUB_SILENCE < Duration::from_secs(120));
        assert!(HUB_SILENCE > Duration::from_secs(60));
    }

    struct NeverDrains;

    impl Sink<Message> for NeverDrains {
        type Error = WsError;

        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), WsError>> {
            std::task::Poll::Pending
        }

        fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> Result<(), WsError> {
            unreachable!("never ready")
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), WsError>> {
            std::task::Poll::Pending
        }

        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), WsError>> {
            std::task::Poll::Pending
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_hello_cannot_push_the_give_up_point_past_the_hubs_own_timeout() {
        let handshake_at = Instant::now();
        assert_eq!(remaining(handshake_at), HUB_SILENCE);
        let msg = notify("hello", serde_json::json!({}), true).unwrap();
        assert!(send(&mut NeverDrains, msg, remaining(handshake_at)).await.is_err());
        assert_eq!(handshake_at.elapsed(), HUB_SILENCE);

        for spent in [0, 30, 89, 90, 200] {
            let last_frame = Instant::now();
            tokio::time::advance(Duration::from_secs(spent)).await;
            assert_eq!(last_frame.elapsed() + remaining(last_frame), HUB_SILENCE.max(last_frame.elapsed()));
        }
    }

    #[test]
    fn a_log_line_names_each_cause_once() {
        use tokio_tungstenite::tungstenite::error::ProtocolError;
        for e in [
            WsError::Io(std::io::ErrorKind::ConnectionReset.into()),
            WsError::Protocol(ProtocolError::ResetWithoutClosingHandshake),
        ] {
            let e = anyhow::Error::new(e).context("write");
            let (line, cause) = (causes(&e), e.root_cause().to_string());
            assert!(line.starts_with("write: "), "{line}");
            assert_eq!(line.matches(&cause).count(), 1, "{line}");
        }
        assert_eq!(causes(&anyhow!("reset").context("write")), "write: reset");
    }

    #[tokio::test]
    async fn a_failed_dial_names_the_address_once() {
        let line = causes(&dial("127.0.0.1", 1, false).await.unwrap_err());
        assert!(line.starts_with("connect: 127.0.0.1:1: "), "{line}");
        assert_eq!(line.matches("127.0.0.1").count(), 1, "{line}");
    }

    #[test]
    fn the_token_travels_in_the_authorization_header_alone() {
        let request = authorized("wss://hub.example.com/api/agent/ws", "s3cret").unwrap();
        assert_eq!(request.headers()["authorization"], "Bearer s3cret");
        assert!(!request.uri().to_string().contains("s3cret"));
    }

    #[test]
    fn a_full_task_list_fits_in_one_frame_and_both_envelopes_parse() {
        let target = format!("https://{}:65535/health", "a".repeat(253));
        let tasks: Vec<_> = (0..MAX_PING_TASKS as i64)
            .map(|id| {
                serde_json::json!({
                    "id": i64::MAX - id,
                    "target": target,
                    "interval": 3600,
                    "kind": "icmp",
                    "expect_code": 0,
                    "expect_keyword": ""
                })
            })
            .collect();
        let v3_payload = serde_json::json!({"tasks": tasks});
        let frame = notify("tasks", &v3_payload, false).unwrap();
        assert!(frame.len() <= MAX_MESSAGE, "{} bytes", frame.len());
        let cbor_frame = notify("tasks", &v3_payload, true).unwrap();
        assert!(cbor_frame.len() < frame.len(), "CBOR frame should be smaller than JSON text");

        assert_eq!(parse_incoming_tasks(v3_payload).unwrap().len(), MAX_PING_TASKS);
        assert_eq!(parse_incoming_tasks(serde_json::json!(tasks)).unwrap().len(), MAX_PING_TASKS);
    }

    #[test]
    fn ping_tasks_keep_their_timers_unless_the_task_changed() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(4)
            .build()
            .unwrap();
        let _g = rt.enter();
        let (tx, _rx) = mpsc::channel(8);
        let ctx = ProbeContext {
            tx,
            reply_method: "ping",
            allow_private: false,
            use_cbor: true,
            tls_cfg: tls_config(),
        };
        let mut running = Vec::new();
        let task = |id, target: &str, interval| PingTask {
            id,
            target: target.into(),
            interval,
            kind: "tcp".into(),
            expect_code: 0,
            expect_keyword: String::new(),
        };

        respawn_ping_tasks(&mut running, vec![task(1, "a:1", 60), task(2, "b:2", 60)], &ctx);
        assert_eq!(running.len(), 2);
        let (first, second) = (running[0].2.id(), running[1].2.id());
        let replaced = running[1].2.abort_handle();

        respawn_ping_tasks(
            &mut running,
            vec![task(1, "a:1", 60), task(2, "c:3", 60), task(3, "d:4", 60)],
            &ctx,
        );
        assert_eq!(running.len(), 3);
        assert_eq!(running[0].2.id(), first, "unchanged task must not be restarted");
        assert_ne!(running[1].2.id(), second, "a retargeted task must be restarted");
        rt.block_on(async { tokio::time::sleep(Duration::from_millis(50)).await });
        assert!(replaced.is_finished());
        assert!(!running[0].2.is_finished());

        respawn_ping_tasks(&mut running, vec![task(9, "e:5", 0)], &ctx);
        rt.block_on(async { tokio::time::sleep(Duration::from_millis(50)).await });
        assert!(!running[0].2.is_finished());

        let flood = (0..500).map(|id| task(id, "f:6", 60)).collect();
        respawn_ping_tasks(&mut running, flood, &ctx);
        assert_eq!(running.len(), MAX_PING_TASKS);
    }

    #[test]
    fn sticky_single_pass_serializer_omits_unchanged_fields_and_reuses_buffer() {
        let sample = |disk: u64| Metrics {
            boot_id: "b".into(),
            iface: String::new(),
            uptime: 10,
            cpu: 1.0,
            cpu_steal: Some(0.2),
            cpu_iowait: Some(0.3),
            load: [0.1, 0.2, 0.3],
            mem_total: 100,
            mem_used: 40,
            mem_cached: Some(20),
            swap_total: 0,
            swap_used: 0,
            disk_total: disk,
            disk_used: 2,
            disk_read: None,
            disk_write: None,
            disks: Vec::new(),
            net_rx_total: 0,
            net_tx_total: 0,
            net_rx: 0,
            net_tx: 0,
            tcp: 1,
            udp: 0,
            procs: 5,
            temp: None,
            containers_running: Some(2),
            containers_total: Some(3),
            containers: Vec::new(),
            gpus: Vec::new(),
            smart: vec![SmartInfo {
                device: "nvme0n1".into(),
                model: "SSD".into(),
                health: "ok".into(),
                temp: Some(38.0),
                wear_pct: Some(1),
                power_hours: Some(100),
            }],
            oom_kills: Some(0),
            routes: vec![RouteInfo {
                carrier: "CT".into(),
                detail: "59.43.* Direct".into(),
                line: "CN2 GIA".into(),
                rtt_ms: Some(34),
            }],
            services: Vec::new(),
            unlocks: Vec::new(),
            pve: Some(PveInfo { lxc_running: 2, lxc_total: 3, qemu_running: 1, qemu_total: 1 }),
            ssh_failed: Some(7),
            ssh_status: None,
            ups: None,
            zfs: Vec::new(),
        };

        let mut buf = Vec::with_capacity(512);
        let decode_params = |msg: Message| -> serde_json::Value {
            let v: serde_json::Value = match msg {
                Message::Text(text) => serde_json::from_str(&text).unwrap(),
                Message::Binary(bin) => cbor_wire::decode(&bin).unwrap(),
                other => panic!("unexpected ws message: {other:?}"),
            };
            assert_eq!(v["method"], "report");
            v["params"].clone()
        };

        let mut old_hub = Sticky::default();
        let p1 = decode_params(old_hub.encode_report(&sample(5), &mut buf, false).unwrap());
        let p2 = decode_params(old_hub.encode_report(&sample(5), &mut buf, true).unwrap());
        assert_eq!(p1, p2, "JSON text and CBOR binary frames decode to identical report payloads");
        assert_eq!(p2["boot_id"], "b");
        assert_eq!(p2["disk_total"], 5);
        assert_eq!(p2["containers_running"], 2);
        assert_eq!(p2["smart"][0]["device"], "nvme0n1");
        assert_eq!(p2["pve"]["lxc_running"], 2);
        assert_eq!(p2["ssh_failed"], 7);

        let mut sticky =
            Sticky::new(vec!["boot_id".into(), "disk_total".into(), "disk_total".into(), "smart".into()]);
        let first = decode_params(sticky.encode_report(&sample(5), &mut buf, true).unwrap());
        assert_eq!(first["boot_id"], "b");
        assert_eq!(first["disk_total"], 5);
        assert!(first.get("smart").is_some());

        let same = decode_params(sticky.encode_report(&sample(5), &mut buf, true).unwrap());
        assert!(same.get("boot_id").is_none());
        assert!(same.get("disk_total").is_none());
        assert!(same.get("smart").is_none());
        assert_eq!(same["cpu"], 1.0);

        let resized = decode_params(sticky.encode_report(&sample(6), &mut buf, false).unwrap());
        assert!(resized.get("boot_id").is_none());
        assert_eq!(resized["disk_total"], 6);
    }

    #[test]
    fn ws_config_and_system_ca_store_prioritize_custom_pem_and_dedup_webpki_roots() {
        let cfg = ws_config();
        assert_eq!(cfg.read_buffer_size, 4096);
        assert_eq!(cfg.write_buffer_size, 4096);
        assert_eq!(cfg.max_write_buffer_size, 16384);
        assert_eq!(cfg.max_message_size, Some(MAX_MESSAGE));
        assert_eq!(cfg.max_frame_size, Some(MAX_MESSAGE));

        let custom_ca = b"\
-----BEGIN CERTIFICATE-----
MIIBZjCCAQygAwIBAgICEAAwCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJbG9jYWxo
b3N0MB4XDTIwMDEwMTAwMDAwMFoXDTM2MTEyODEzMDgyNFowFDESMBAGA1UEAwwJ
bG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEErExdzk9VRjo17wk
e8deCd6Qa57iivH9E1dWVAnrjoDuAHJ+0ayndVr0iBdOdVm6esRQYjfK8TCnpDVh
oeTSi6NOMEwwGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMA8GA1UdEwEB/wQF
MAMBAf8wHQYDVR0OBBYEFLPe+iRqpHoC0dkTtEsulhgf7YCJMAoGCCqGSM49BAMC
A0gAMEUCIQCK9pnEXWptF9G/qRe3nE2rcmYgIyoz6c0AmS+LkvlO5gIgD5yVHG9H
Fk9sS1L7C1aB+7gCp6LaXlvduDcPi+u+tdA=
-----END CERTIFICATE-----
";
        let mut store = rustls::RootCertStore::empty();
        assert_eq!(load_pem_roots(&mut store, custom_ca), 1);
        merge_webpki_roots(&mut store);
        let count_after_first = store.len();
        assert_eq!(count_after_first, 1 + webpki_roots::TLS_SERVER_ROOTS.len());
        merge_webpki_roots(&mut store);
        assert_eq!(store.len(), count_after_first, "duplicate webpki roots must not accumulate");
        let _ = tls_config();
    }

    #[test]
    fn env_file_parser_handles_comments_quotes_and_whitespace() {
        let content = "
            # Comment line
            MONITOR_SERVER = https://status.example.com
            MONITOR_TOKEN=\"tok-abc-123\"
            MONITOR_IFACE='eth0,-docker0'
            MONITOR_ALLOW_PRIVATE_PING=1
        ";
        let map = parse_env_file_map(content);
        assert_eq!(map.get("MONITOR_SERVER").map(String::as_str), Some("https://status.example.com"));
        assert_eq!(map.get("MONITOR_TOKEN").map(String::as_str), Some("tok-abc-123"));
        assert_eq!(map.get("MONITOR_IFACE").map(String::as_str), Some("eth0,-docker0"));
        assert!(parse_bool_flag(map.get("MONITOR_ALLOW_PRIVATE_PING").unwrap()));
        assert!(parse_cbor_enabled(None));
        assert!(parse_cbor_enabled(Some("1")));
        assert!(parse_cbor_enabled(Some("true")));
        assert!(!parse_cbor_enabled(Some("0")));
        assert!(!parse_cbor_enabled(Some("false")));
        assert!(!parse_cbor_enabled(Some("OFF")));
    }
}
