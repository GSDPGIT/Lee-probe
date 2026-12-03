//! v4.0 Background Inspector:
//! 1. Watched service / process / local-port health checks (`services`, every 10s)
//! 2. Carrier return-route ASN/hop fingerprinting (`routes`, opt-in every 12h)
//! 3. Non-intrusive Streaming & AI region unlock checks (`unlocks`, opt-in every 12h)

use std::net::IpAddr;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rustls::pki_types::ServerName;
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio_rustls::TlsConnector;

use crate::collect::{RouteInfo, ServiceStatus, UnlockInfo};

const MAX_WATCH_TARGETS: usize = 16;
const SERVICE_CHECK_INTERVAL: Duration = Duration::from_secs(10);
const DEEP_PROBE_INTERVAL: Duration = Duration::from_secs(12 * 3600);
const TRACE_DEADLINE: Duration = Duration::from_secs(10);
const UNLOCK_DEADLINE: Duration = Duration::from_secs(4);

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
pub struct NodeConfig {
    #[serde(default)]
    pub watch_targets: Vec<String>,
    #[serde(default)]
    pub enable_route_check: bool,
    #[serde(default)]
    pub enable_unlock_check: bool,
    #[serde(default)]
    pub enable_ssh_audit: bool,
    #[serde(default)]
    pub enable_homelab: bool,
}

#[derive(Default, Clone)]
pub struct InspectorSnapshot {
    pub services: Vec<ServiceStatus>,
    pub routes: Vec<RouteInfo>,
    pub unlocks: Vec<UnlockInfo>,
}

pub type SharedInspector = Arc<Mutex<InspectorSnapshot>>;

pub fn new_shared_inspector() -> SharedInspector {
    Arc::new(Mutex::new(InspectorSnapshot::default()))
}

pub fn read_snapshot(shared: &SharedInspector) -> InspectorSnapshot {
    shared.lock().map(|g| g.clone()).unwrap_or_default()
}

/// Spawns or replaces the background inspector tasks for the active `NodeConfig`.
pub fn respawn_inspector(
    handles: &mut Vec<tokio::task::JoinHandle<()>>,
    cfg: NodeConfig,
    shared: &SharedInspector,
    tls_cfg: &Arc<rustls::ClientConfig>,
) {
    for h in handles.drain(..) {
        h.abort();
    }

    let targets: Vec<String> = cfg
        .watch_targets
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.len() <= 96)
        .take(MAX_WATCH_TARGETS)
        .collect();

    if targets.is_empty() {
        if let Ok(mut g) = shared.lock() {
            g.services.clear();
        }
    } else {
        let state = Arc::clone(shared);
        handles.push(tokio::spawn(async move {
            let mut ticker = tokio::time::interval(SERVICE_CHECK_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                let results = check_all_services(&targets).await;
                if let Ok(mut g) = state.lock() {
                    g.services = results;
                }
            }
        }));
    }

    if cfg.enable_route_check {
        let state = Arc::clone(shared);
        handles.push(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(12)).await;
            let mut ticker = tokio::time::interval(DEEP_PROBE_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                let routes = probe_carrier_routes().await;
                if !routes.is_empty() {
                    if let Ok(mut g) = state.lock() {
                        g.routes = routes;
                    }
                }
            }
        }));
    } else if let Ok(mut g) = shared.lock() {
        g.routes.clear();
    }

    if cfg.enable_unlock_check {
        let state = Arc::clone(shared);
        let tls = Arc::clone(tls_cfg);
        handles.push(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(16)).await;
            let mut ticker = tokio::time::interval(DEEP_PROBE_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                let unlocks = probe_unlocks(&tls).await;
                if !unlocks.is_empty() {
                    if let Ok(mut g) = state.lock() {
                        g.unlocks = unlocks;
                    }
                }
            }
        }));
    } else if let Ok(mut g) = shared.lock() {
        g.unlocks.clear();
    }
}

// ---- 1. Service / Process / Port Health Watcher ----

fn is_safe_identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && !s.starts_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'@'))
}

async fn check_all_services(targets: &[String]) -> Vec<ServiceStatus> {
    #[cfg(target_os = "linux")]
    let linux_ports = read_linux_listening_ports();
    #[cfg(target_os = "linux")]
    let linux_procs = read_linux_process_names();
    #[cfg(windows)]
    let win_procs = read_windows_process_names();

    let mut out = Vec::with_capacity(targets.len());
    for raw in targets {
        let (kind, name) = match raw.split_once(':') {
            Some((k, n)) => (k.trim().to_ascii_lowercase(), n.trim()),
            None => {
                if raw.bytes().all(|b| b.is_ascii_digit()) {
                    ("port".to_owned(), raw.as_str())
                } else {
                    ("proc".to_owned(), raw.as_str())
                }
            }
        };
        if name.is_empty() {
            continue;
        }

        let (ok, detail) = match kind.as_str() {
            "port" => {
                if let Some(port) = name.parse::<u16>().ok().filter(|&p| p > 0) {
                    #[cfg(target_os = "linux")]
                    let listening = linux_ports.contains(&port);
                    #[cfg(not(target_os = "linux"))]
                    let listening = probe_local_port(port).await;
                    (listening, if listening { format!("listening :{port}") } else { format!("closed :{port}") })
                } else {
                    (false, "invalid port".into())
                }
            }
            "systemd" => {
                if is_safe_identifier(name) {
                    let active = check_systemd_unit(name).await;
                    (active, if active { "active".into() } else { "inactive".into() })
                } else {
                    (false, "invalid unit".into())
                }
            }
            "win_svc" => {
                if is_safe_identifier(name) {
                    let running = check_windows_service(name);
                    (running, if running { "running".into() } else { "stopped".into() })
                } else {
                    (false, "invalid service".into())
                }
            }
            _ => {
                if is_safe_identifier(name) {
                    #[cfg(target_os = "linux")]
                    let alive = linux_procs.iter().any(|p| p.eq_ignore_ascii_case(name));
                    #[cfg(windows)]
                    let alive = win_procs.iter().any(|p| p.eq_ignore_ascii_case(name) || p.eq_ignore_ascii_case(&format!("{name}.exe")));
                    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
                    let alive = check_bsd_proc(name).await;
                    (alive, if alive { "running".into() } else { "not found".into() })
                } else {
                    (false, "invalid process".into())
                }
            }
        };

        let norm_kind = match kind.as_str() {
            "port" | "systemd" | "win_svc" => kind,
            _ => "proc".into(),
        };
        out.push(ServiceStatus {
            detail,
            kind: norm_kind,
            name: name.to_owned(),
            ok,
            target: raw.clone(),
        });
    }
    out
}

#[cfg(target_os = "linux")]
pub(crate) fn read_linux_listening_ports() -> Vec<u16> {
    let mut ports = Vec::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(text) = std::fs::read_to_string(path) else { continue };
        for line in text.lines().skip(1) {
            let mut cols = line.split_ascii_whitespace();
            let _slot = cols.next();
            let Some(local) = cols.next() else { continue };
            let _rem = cols.next();
            let Some(state) = cols.next() else { continue };
            // `0A` == `TCP_LISTEN`
            if state != "0A" {
                continue;
            }
            if let Some((_, hex_port)) = local.rsplit_once(':') {
                if let Ok(port) = u16::from_str_radix(hex_port, 16) {
                    if !ports.contains(&port) {
                        ports.push(port);
                    }
                }
            }
        }
    }
    ports
}

#[cfg(target_os = "linux")]
fn read_linux_process_names() -> Vec<String> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else { return out };
    for entry in entries.flatten() {
        let fname = entry.file_name();
        if !fname.as_encoded_bytes().iter().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if let Ok(comm) = std::fs::read_to_string(entry.path().join("comm")) {
            let trimmed = comm.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_owned());
            }
        }
    }
    out
}

#[cfg(not(target_os = "linux"))]
async fn probe_local_port(port: u16) -> bool {
    let v4 = tokio::time::timeout(
        Duration::from_millis(200),
        TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)),
    )
    .await;
    if matches!(v4, Ok(Ok(_))) {
        return true;
    }
    let v6 = tokio::time::timeout(
        Duration::from_millis(200),
        TcpStream::connect((std::net::Ipv6Addr::LOCALHOST, port)),
    )
    .await;
    matches!(v6, Ok(Ok(_)))
}

async fn check_systemd_unit(unit: &str) -> bool {
    #[cfg(target_os = "linux")]
    {
        let full = if unit.contains('.') { unit.to_owned() } else { format!("{unit}.service") };
        let res = tokio::time::timeout(
            Duration::from_secs(2),
            Command::new("systemctl")
                .args(["is-active", "--quiet", "--", &full])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status(),
        )
        .await;
        matches!(res, Ok(Ok(st)) if st.success())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = unit;
        false
    }
}

fn check_windows_service(name: &str) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Services::{
            CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatus,
            SC_MANAGER_CONNECT, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_STATUS,
        };
        unsafe {
            let scm = OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_CONNECT);
            if scm.is_null() {
                return false;
            }
            let wide: Vec<u16> = format!("{name}\0").encode_utf16().collect();
            let svc = OpenServiceW(scm, wide.as_ptr(), SERVICE_QUERY_STATUS);
            if svc.is_null() {
                let _ = CloseServiceHandle(scm);
                return false;
            }
            let mut status: SERVICE_STATUS = std::mem::zeroed();
            let ok = QueryServiceStatus(svc, &raw mut status);
            let _ = CloseServiceHandle(svc);
            let _ = CloseServiceHandle(scm);
            ok != 0 && status.dwCurrentState == SERVICE_RUNNING
        }
    }
    #[cfg(not(windows))]
    {
        let _ = name;
        false
    }
}

#[cfg(windows)]
pub(crate) fn read_windows_process_names() -> Vec<String> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut names = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return names;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &raw mut entry) != 0 {
            loop {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                let exe = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if !exe.is_empty() {
                    names.push(exe);
                }
                if Process32NextW(snap, &raw mut entry) == 0 {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    names
}

#[cfg(any(target_os = "macos", target_os = "freebsd"))]
async fn check_bsd_proc(name: &str) -> bool {
    let res = tokio::time::timeout(
        Duration::from_secs(2),
        Command::new("pgrep")
            .args(["-x", "--", name])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status(),
    )
    .await;
    matches!(res, Ok(Ok(st)) if st.success())
}

// ---- 2. Carrier Return-Route Fingerprinting ----

const CARRIER_TARGETS: &[(&str, &str)] = &[
    ("CT", "113.108.81.189"),
    ("CU", "210.21.196.6"),
    ("CM", "120.196.165.24"),
];

/// Classifies an ordered list of return-route hop IPs into well-known carrier
/// backbone / premium route tiers (`CN2 GIA`, `163`, `CU 9929`, `CU 4837`, `CMIN2`, `CMI`, etc.).
pub fn classify_route_hops(carrier: &str, hops: &[IpAddr]) -> (&'static str, &'static str) {
    let mut has_59_43 = false;
    let mut has_202_97 = false;
    let mut has_9929 = false;
    let mut has_4837 = false;
    let mut has_cmin2 = false;
    let mut has_cmi = false;
    let mut has_ctg = false;

    for ip in hops {
        let IpAddr::V4(v4) = ip else { continue };
        let [a, b, c, _] = v4.octets();
        if a == 59 && b == 43 {
            has_59_43 = true;
        } else if a == 202 && b == 97 {
            has_202_97 = true;
        } else if (a == 218 && b == 105) || (a == 210 && b == 51) {
            has_9929 = true;
        } else if a == 219 && b == 158 {
            has_4837 = true;
        } else if (a == 223 && b == 118) || (a == 223 && b == 120 && matches!(c, 2 | 16 | 17 | 19)) {
            has_cmin2 = true;
        } else if (a == 223 && b == 120) || (a == 221 && b == 183) || (a == 221 && b == 176) {
            has_cmi = true;
        } else if a == 203 && b == 22 {
            has_ctg = true;
        }
    }

    if has_59_43 && has_202_97 {
        return ("CN2 GT", "AS4809/AS4134 混合半程");
    }
    if has_59_43 {
        return ("CN2 GIA", "59.43.* 全程精品网");
    }
    if has_9929 {
        return ("CU 9929", "AS9929 联通精品网");
    }
    if has_cmin2 {
        return ("CMIN2", "AS58807 移动精品网");
    }
    if has_ctg {
        return ("CTGNet", "AS23764 电信国际精品");
    }
    if has_202_97 {
        return ("163 骨干", "AS4134 202.97.* 普通直连");
    }
    if has_4837 {
        return ("CU 4837", "AS4837 联通普通骨干");
    }
    if has_cmi {
        return ("CMI", "AS58453 移动国际直连");
    }

    match carrier {
        "CT" => ("CT 国际", "国际 BGP 路由"),
        "CU" => ("CU 国际", "国际 BGP 路由"),
        "CM" => ("CM 国际", "国际 BGP 路由"),
        _ => ("BGP", "国际直连路由"),
    }
}

async fn probe_carrier_routes() -> Vec<RouteInfo> {
    let mut out = Vec::new();
    for &(carrier, target) in CARRIER_TARGETS {
        if let Some((hops, rtt_ms)) = run_traceroute(target).await {
            if !hops.is_empty() {
                let (line, detail) = classify_route_hops(carrier, &hops);
                out.push(RouteInfo {
                    carrier: carrier.to_owned(),
                    detail: detail.to_owned(),
                    line: line.to_owned(),
                    rtt_ms,
                });
            }
        }
    }
    out
}

async fn run_traceroute(target: &str) -> Option<(Vec<IpAddr>, Option<u32>)> {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("tracert");
        c.creation_flags(0x0800_0000);
        c.args(["-d", "-h", "18", "-w", "600", target]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("traceroute");
        c.args(["-n", "-q", "1", "-w", "1", "-m", "18", target]);
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let out = tokio::time::timeout(TRACE_DEADLINE, cmd.output()).await.ok()?.ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    Some(parse_traceroute_output(&text))
}

pub fn parse_traceroute_output(text: &str) -> (Vec<IpAddr>, Option<u32>) {
    let mut hops = Vec::new();
    let mut last_rtt = None;
    for line in text.lines().skip(1) {
        for tok in line.split_ascii_whitespace() {
            let cleaned = tok.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ','));
            if let Ok(ip) = cleaned.parse::<IpAddr>() {
                if !hops.contains(&ip) {
                    hops.push(ip);
                }
            }
        }
        let tokens: Vec<&str> = line.split_ascii_whitespace().collect();
        for win in tokens.windows(2) {
            if win[1].eq_ignore_ascii_case("ms") {
                let num_str = win[0].trim_start_matches('<');
                if let Ok(ms) = num_str.parse::<f64>() {
                    if (0.0..5000.0).contains(&ms) {
                        last_rtt = Some(ms.round() as u32);
                    }
                }
            }
        }
    }
    (hops, last_rtt)
}

// ---- 3. Non-Intrusive Streaming & AI Unlock Prober ----

const AI_BLOCKED_REGIONS: &[&str] = &["CN", "HK", "MO", "RU", "BY", "IR", "KP", "CU", "SY"];

async fn probe_unlocks(tls_cfg: &Arc<rustls::ClientConfig>) -> Vec<UnlockInfo> {
    let mut out = Vec::new();

    if let Some(nf) = check_netflix(tls_cfg).await {
        out.push(nf);
    }
    if let Some(gpt) = check_cf_trace_unlock(tls_cfg, "ChatGPT", "chatgpt.com").await {
        out.push(gpt);
    }
    if let Some(claude) = check_cf_trace_unlock(tls_cfg, "Claude", "claude.ai").await {
        out.push(claude);
    }
    if let Some(yt) = check_youtube(tls_cfg).await {
        out.push(yt);
    }
    out
}

async fn https_fetch_head_or_small(
    tls_cfg: &Arc<rustls::ClientConfig>,
    host: &str,
    path: &str,
) -> Option<(u16, String, String)> {
    let fut = async {
        let stream = TcpStream::connect((host, 443)).await.ok()?;
        let server_name = ServerName::try_from(host.to_owned()).ok()?;
        let connector = TlsConnector::from(Arc::clone(tls_cfg));
        let mut tls = connector.connect(server_name, stream).await.ok()?;
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36\r\nAccept: text/html,*/*\r\nConnection: close\r\n\r\n"
        );
        tls.write_all(req.as_bytes()).await.ok()?;
        tls.flush().await.ok()?;

        let mut buf = Vec::with_capacity(4096);
        let mut chunk = [0u8; 1024];
        while buf.len() < 4096 {
            let Ok(n) = tls.read(&mut chunk).await else { break };
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let raw = String::from_utf8_lossy(&buf).into_owned();
        let (hdr, body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
        let code = hdr
            .lines()
            .next()?
            .split_ascii_whitespace()
            .nth(1)?
            .parse::<u16>()
            .ok()?;
        Some((code, hdr.to_owned(), body.to_owned()))
    };
    tokio::time::timeout(UNLOCK_DEADLINE, fut).await.ok().flatten()
}

fn extract_header_region(headers: &str) -> String {
    for line in headers.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(loc) = lower.strip_prefix("location:") {
            // Netflix redirects e.g. `https://www.netflix.com/sg-en/title/...` or `/hk/title/...`
            for seg in loc.trim().split('/') {
                if seg.len() == 2 && seg.bytes().all(|b| b.is_ascii_alphabetic()) {
                    return seg.to_ascii_uppercase();
                }
                if seg.len() == 5 && seg.as_bytes()[2] == b'-' {
                    let cc = &seg[..2];
                    if cc.bytes().all(|b| b.is_ascii_alphabetic()) {
                        return cc.to_ascii_uppercase();
                    }
                }
            }
        }
    }
    String::new()
}

async fn check_netflix(tls_cfg: &Arc<rustls::ClientConfig>) -> Option<UnlockInfo> {
    // `81280792` = Lego Ninjago (non-original licensed title), `80018499` = Netflix Original test title.
    let (code, hdr, _) = https_fetch_head_or_small(tls_cfg, "www.netflix.com", "/title/81280792").await?;
    let region = extract_header_region(&hdr);
    if matches!(code, 200 | 301 | 302) && !hdr.to_ascii_lowercase().contains("notavailable") {
        return Some(UnlockInfo {
            region,
            service: "Netflix".into(),
            status: "ok".into(),
        });
    }
    let (orig_code, orig_hdr, _) = https_fetch_head_or_small(tls_cfg, "www.netflix.com", "/title/80018499").await?;
    if matches!(orig_code, 200 | 301 | 302) {
        Some(UnlockInfo {
            region: extract_header_region(&orig_hdr),
            service: "Netflix".into(),
            status: "org".into(),
        })
    } else {
        Some(UnlockInfo {
            region: String::new(),
            service: "Netflix".into(),
            status: "no".into(),
        })
    }
}

async fn check_cf_trace_unlock(
    tls_cfg: &Arc<rustls::ClientConfig>,
    service: &str,
    host: &str,
) -> Option<UnlockInfo> {
    let (code, _, body) = https_fetch_head_or_small(tls_cfg, host, "/cdn-cgi/trace").await?;
    if code >= 500 {
        return None;
    }
    let mut loc = String::new();
    for line in body.lines() {
        if let Some(v) = line.strip_prefix("loc=") {
            loc = v.trim().to_ascii_uppercase();
            break;
        }
    }
    if loc.is_empty() {
        return None;
    }
    let blocked = AI_BLOCKED_REGIONS.contains(&loc.as_str()) || code == 403;
    Some(UnlockInfo {
        region: loc,
        service: service.to_owned(),
        status: if blocked { "no".into() } else { "ok".into() },
    })
}

async fn check_youtube(tls_cfg: &Arc<rustls::ClientConfig>) -> Option<UnlockInfo> {
    let (code, _, body) = https_fetch_head_or_small(tls_cfg, "www.youtube.com", "/premium").await?;
    if code >= 500 {
        return None;
    }
    let restricted = body.contains(" YouTube Premium is not available in your country");
    let mut region = String::new();
    if let Some(idx) = body.find("\"countryCode\":\"") {
        let rest = &body[idx + 15..];
        if let Some(end) = rest.find('"') {
            if end == 2 {
                region = rest[..2].to_ascii_uppercase();
            }
        }
    }
    Some(UnlockInfo {
        region,
        service: "YouTube".into(),
        status: if restricted { "no".into() } else { "ok".into() },
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn route_hop_classifier_distinguishes_premium_and_standard_carrier_tiers() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert_eq!(
            classify_route_hops("CT", &[ip("10.0.0.1"), ip("59.43.187.21"), ip("113.108.81.189")]),
            ("CN2 GIA", "59.43.* 全程精品网")
        );
        assert_eq!(
            classify_route_hops("CT", &[ip("202.97.34.1"), ip("59.43.130.2")]),
            ("CN2 GT", "AS4809/AS4134 混合半程")
        );
        assert_eq!(
            classify_route_hops("CT", &[ip("202.97.51.9"), ip("113.108.81.189")]),
            ("163 骨干", "AS4134 202.97.* 普通直连")
        );
        assert_eq!(
            classify_route_hops("CU", &[ip("218.105.2.1"), ip("210.21.196.6")]),
            ("CU 9929", "AS9929 联通精品网")
        );
        assert_eq!(
            classify_route_hops("CU", &[ip("219.158.10.1"), ip("210.21.196.6")]),
            ("CU 4837", "AS4837 联通普通骨干")
        );
        assert_eq!(
            classify_route_hops("CM", &[ip("223.118.10.5"), ip("120.196.165.24")]),
            ("CMIN2", "AS58807 移动精品网")
        );
        assert_eq!(
            classify_route_hops("CM", &[ip("221.183.55.1"), ip("120.196.165.24")]),
            ("CMI", "AS58453 移动国际直连")
        );
    }

    #[test]
    fn traceroute_parser_extracts_hop_ips_and_last_rtt() {
        let sample = "\
traceroute to 113.108.81.189 (113.108.81.189), 18 hops max, 60 byte packets
 1  103.214.20.1  0.612 ms
 2  59.43.246.197  1.402 ms
 3  *
 4  59.43.138.58  33.78 ms
 5  113.108.81.189  34.21 ms
";
        let (hops, rtt) = parse_traceroute_output(sample);
        assert_eq!(hops.len(), 4);
        assert_eq!(rtt, Some(34));
        assert_eq!(classify_route_hops("CT", &hops).0, "CN2 GIA");
    }

    #[test]
    fn safe_identifier_rejects_leading_dash_flags() {
        assert!(is_safe_identifier("nginx"));
        assert!(is_safe_identifier("docker-proxy"));
        assert!(!is_safe_identifier(""));
        assert!(!is_safe_identifier("-f"));
        assert!(!is_safe_identifier("--exact"));
    }
}
