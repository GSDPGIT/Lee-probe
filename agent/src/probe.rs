//! TCP, ICMP, HTTP, and HTTPS service probing, RFC 3550 interarrival jitter
//! estimation, and zero-dependency ASN.1 DER X.509 `notAfter` inspection.

use std::net::{IpAddr, SocketAddr};
use std::process::Stdio;
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustls::pki_types::{CertificateDer, ServerName};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio_rustls::TlsConnector;

use crate::collect;

/// Ceiling on concurrent probe loops enforced by the agent regardless of hub frames.
pub const MAX_PING_TASKS: usize = 64;

/// Deadline for a single TCP SYN handshake, strictly below Linux's 1 s initial RTO.
pub const HANDSHAKE_DEADLINE: Duration = Duration::from_millis(900);

/// Deadline for a single ICMP Echo round-trip.
#[cfg(target_os = "linux")]
const ICMP_DEADLINE: Duration = Duration::from_millis(1000);

/// Outer deadline for OS `ping` CLI fallback subprocesses.
const PING_CLI_DEADLINE: Duration = Duration::from_millis(1200);

/// Deadline for DNS resolution on HTTP/HTTPS probes before dropping the sample.
const HTTP_DNS_DEADLINE: Duration = Duration::from_secs(3);

/// Per-address deadline covering TCP + TLS + HTTP request/headers/body read.
const HTTP_PROBE_DEADLINE: Duration = Duration::from_secs(5);

/// Maximum resolved addresses attempted per probe round.
pub const MAX_PING_ADDRS: usize = 3;

/// Maximum HTTP response header bytes buffered while searching for `\r\n\r\n`.
const MAX_HEADER_BYTES: usize = 8 * 1024;

/// Maximum HTTP response body bytes inspected when matching `expect_keyword`.
const MAX_BODY_BYTES: usize = 16 * 1024;

/// Signature payload carried inside 16-byte ICMP Echo Request packets.
#[cfg(any(target_os = "linux", test))]
const ICMP_ECHO_MAGIC: [u8; 8] = *b"LEEPROBE";

#[cfg(target_os = "linux")]
static ICMP_SEQ: AtomicU16 = AtomicU16::new(1);

fn default_kind() -> String {
    "tcp".to_owned()
}

#[derive(Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct PingTask {
    pub id: i64,
    pub target: String,
    pub interval: u64,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub expect_code: i32,
    #[serde(default)]
    pub expect_keyword: String,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct PingResult {
    pub task_id: i64,
    pub latency_ms: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jitter_ms: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cert_days: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chain_ok: Option<bool>,
}

impl PingResult {
    fn failed(task_id: i64) -> Self {
        Self {
            task_id,
            latency_ms: -1,
            jitter_ms: None,
            status_code: None,
            cert_days: None,
            chain_ok: None,
        }
    }
}

/// Per-task RFC 3550 smoothed interarrival jitter estimator (`J += (|D| - J) / 16.0`).
#[derive(Default, Clone, Debug)]
pub struct JitterEstimator {
    prev_latency_ms: Option<i32>,
    jitter: f64,
}

impl JitterEstimator {
    pub fn update(&mut self, latency_ms: i32) -> Option<i32> {
        if latency_ms < 0 {
            return None;
        }
        let out = match self.prev_latency_ms {
            Some(prev) => {
                let diff = f64::from(latency_ms.abs_diff(prev));
                self.jitter += (diff - self.jitter) / 16.0;
                Some((self.jitter.round() as i32).max(0))
            }
            None => None,
        };
        self.prev_latency_ms = Some(latency_ms);
        out
    }
}

/// Runs one probe round (`tcp`, `icmp`, or `http`), returning `None` only when DNS
/// name resolution overruns its deadline so slow resolvers omit samples instead of
/// recording artificial packet loss.
pub async fn execute_probe(
    task: &PingTask,
    allow_private: bool,
    tls_cfg: &Arc<rustls::ClientConfig>,
) -> Option<PingResult> {
    if task.kind.eq_ignore_ascii_case("http") || task.kind.eq_ignore_ascii_case("https") {
        http_probe(task, allow_private, tls_cfg).await
    } else if task.kind.eq_ignore_ascii_case("icmp") {
        let latency = icmp_ping(&task.target, allow_private).await?;
        Some(PingResult {
            task_id: task.id,
            latency_ms: latency,
            jitter_ms: None,
            status_code: None,
            cert_days: None,
            chain_ok: None,
        })
    } else {
        let latency = tcp_ping(&task.target, allow_private).await?;
        Some(PingResult {
            task_id: task.id,
            latency_ms: latency,
            jitter_ms: None,
            status_code: None,
            cert_days: None,
            chain_ok: None,
        })
    }
}

/// TCP handshake round-trip time in milliseconds; `-1` when unreachable or
/// blocked by private-IP policy; `None` when DNS lookup timed out.
pub async fn tcp_ping(target: &str, allow_private: bool) -> Option<i32> {
    // Fast-path: literal `IP:port` / `[IPv6]:port` skips `lookup_host` and its blocking thread.
    if let Ok(addr) = target.parse::<SocketAddr>() {
        if !allow_private && !collect::is_public(addr.ip()) {
            return Some(-1);
        }
        return Some(handshake(std::iter::once(addr)).await);
    }

    let Ok(resolved) = tokio::time::timeout(HANDSHAKE_DEADLINE, tokio::net::lookup_host(target)).await else {
        return None;
    };
    let Ok(addresses) = resolved else {
        return Some(-1);
    };
    let filtered = addresses.filter(|a| allow_private || collect::is_public(a.ip()));
    Some(handshake(filtered).await)
}

pub async fn handshake(addresses: impl Iterator<Item = SocketAddr>) -> i32 {
    for address in addresses.take(MAX_PING_ADDRS) {
        let started = std::time::Instant::now();
        if let Ok(Ok(_)) = tokio::time::timeout(HANDSHAKE_DEADLINE, TcpStream::connect(address)).await {
            return started.elapsed().as_millis().min(i32::MAX as u128) as i32;
        }
    }
    -1
}

// ---- Unprivileged ICMP Echo Probing + Cross-Platform `ping` Fallback ----

/// Strips optional scheme, `:port`, or `[IPv6]:port` brackets so `icmp` targets
/// accept bare IPs (`203.0.113.1`, `2001:4860:4860::8888`), `host:port`, or domain names.
pub fn extract_icmp_host(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace() || b == b'@')
    {
        return None;
    }
    let no_scheme = match trimmed.split_once("://") {
        Some((_, rest)) => rest,
        None => trimmed,
    };
    let authority = no_scheme.split('/').next().unwrap_or(no_scheme);
    if authority.is_empty() {
        return None;
    }
    if authority.parse::<IpAddr>().is_ok() {
        return Some(authority);
    }
    if let Some(after_open) = authority.strip_prefix('[') {
        let (v6, tail) = after_open.split_once(']')?;
        if v6.is_empty() {
            return None;
        }
        if !tail.is_empty() {
            let port_str = tail.strip_prefix(':')?;
            let _ = port_str.parse::<u16>().ok().filter(|&p| p > 0)?;
        }
        return Some(v6);
    }
    if let Some((host, port_str)) = authority.rsplit_once(':') {
        if !host.is_empty() && !host.contains(':') && port_str.parse::<u16>().is_ok() {
            return Some(host);
        }
    }
    if authority.contains(':') {
        return None;
    }
    Some(authority)
}

/// Computes RFC 1071 ones'-complement Internet checksum.
#[cfg(any(target_os = "linux", test))]
pub fn icmp_checksum(data: &[u8]) -> u16 {
    let mut sum = 0u32;
    let (pairs, rem) = data.as_chunks::<2>();
    for &pair in pairs {
        sum += u32::from(u16::from_be_bytes(pair));
    }
    if let &[last] = rem {
        sum += u32::from(u16::from_be_bytes([last, 0]));
    }
    while (sum >> 16) != 0 {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !(sum as u16)
}

/// Builds a 16-byte ICMP (type 8) or ICMPv6 (type 128) Echo Request packet.
#[cfg(any(target_os = "linux", test))]
pub fn build_icmp_echo_request(is_ipv6: bool, ident: u16, seq: u16, payload: &[u8; 8]) -> [u8; 16] {
    let mut pkt = [0u8; 16];
    pkt[0] = if is_ipv6 { 128 } else { 8 };
    pkt[1] = 0;
    pkt[4..6].copy_from_slice(&ident.to_be_bytes());
    pkt[6..8].copy_from_slice(&seq.to_be_bytes());
    pkt[8..16].copy_from_slice(payload);
    let csum = icmp_checksum(&pkt);
    pkt[2..4].copy_from_slice(&csum.to_be_bytes());
    pkt
}

/// Validates an incoming ICMP (type 0) or ICMPv6 (type 129) Echo Reply packet,
/// handling both bare `SOCK_DGRAM` ICMP frames and IPv4-header-prefixed frames.
#[cfg(any(target_os = "linux", test))]
pub fn parse_icmp_echo_reply(
    is_ipv6: bool,
    raw: &[u8],
    expected_seq: u16,
    expected_payload: &[u8; 8],
) -> bool {
    let icmp = if !is_ipv6 && raw.len() >= 20 && (raw[0] >> 4) == 4 && raw[0] != 0 {
        let ihl = usize::from(raw[0] & 0x0f) * 4;
        if ihl < 20 || raw.len() < ihl + 16 {
            return false;
        }
        &raw[ihl..]
    } else {
        raw
    };
    if icmp.len() < 16 {
        return false;
    }
    let expected_type = if is_ipv6 { 129 } else { 0 };
    if icmp[0] != expected_type || icmp[1] != 0 {
        return false;
    }
    let seq = u16::from_be_bytes([icmp[6], icmp[7]]);
    seq == expected_seq && &icmp[8..16] == expected_payload
}

/// Extracts integer millisecond RTT from cross-platform `ping` stdout (`Linux`, `macOS`,
/// `FreeBSD`, and localized `Windows` output such as `time=12.4 ms`, `time<1ms`, `时间=8ms`).
pub fn parse_ping_output(stdout: &str) -> Option<i32> {
    for line in stdout.lines() {
        let lower = line.to_ascii_lowercase();
        // Match explicit `time=` / `time<` / localized markers first (covers both IPv4 & IPv6).
        for marker in [
            "time=",
            "time<",
            "temps=",
            "temps<",
            "zeit=",
            "zeit<",
            "时间=",
            "时间<",
            "時間=",
            "時間<",
            "시간=",
            "시간<",
            "время=",
            "время<",
        ] {
            if let Some(idx) = lower.find(marker) {
                if marker.ends_with('<') {
                    return Some(0);
                }
                if let Some(ms) = parse_ms_number(&lower[idx + marker.len()..]) {
                    return Some(ms);
                }
            }
        }
        // Fallback for any other non-Latin locale on Windows/Unix (`ttl=`, `hlim=`, or `: ` reply line):
        // look for `<1ms` or `=<digits>ms`.
        if lower.contains("ttl=") || lower.contains("hlim=") || lower.contains(": ") {
            for (i, b) in lower.bytes().enumerate() {
                if b == b'<' && lower[i + 1..].trim_start().starts_with("1ms") {
                    return Some(0);
                }
                if b == b'=' {
                    if let Some((ms, unit_after)) = parse_ms_with_unit(&lower[i + 1..]) {
                        if unit_after {
                            return Some(ms);
                        }
                    }
                }
            }
        }
    }
    None
}

fn parse_ms_number(s: &str) -> Option<i32> {
    let trimmed = s.trim_start();
    let len = trimmed.bytes().take_while(|b| b.is_ascii_digit() || *b == b'.').count();
    if len == 0 {
        return None;
    }
    let val = trimmed[..len].parse::<f64>().ok()?;
    if !val.is_finite() || val < 0.0 {
        return None;
    }
    Some((val.round() as i64).min(i64::from(i32::MAX)) as i32)
}

fn parse_ms_with_unit(s: &str) -> Option<(i32, bool)> {
    let trimmed = s.trim_start();
    let len = trimmed.bytes().take_while(|b| b.is_ascii_digit() || *b == b'.').count();
    if len == 0 {
        return None;
    }
    let val = trimmed[..len].parse::<f64>().ok()?;
    let rest = trimmed[len..].trim_start();
    let has_ms = rest.starts_with("ms");
    Some(((val.round() as i64).min(i64::from(i32::MAX)) as i32, has_ms))
}

pub async fn icmp_ping(target: &str, allow_private: bool) -> Option<i32> {
    let Some(host) = extract_icmp_host(target) else {
        return Some(-1);
    };

    let mut ips: Vec<IpAddr> = Vec::with_capacity(MAX_PING_ADDRS);
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !allow_private && !collect::is_public(ip) {
            return Some(-1);
        }
        ips.push(ip);
    } else {
        let Ok(resolved) =
            tokio::time::timeout(HANDSHAKE_DEADLINE, tokio::net::lookup_host((host, 0))).await
        else {
            return None;
        };
        let Ok(addrs) = resolved else {
            return Some(-1);
        };
        for addr in addrs {
            let ip = addr.ip();
            if (allow_private || collect::is_public(ip)) && !ips.contains(&ip) {
                ips.push(ip);
                if ips.len() >= MAX_PING_ADDRS {
                    break;
                }
            }
        }
    }

    if ips.is_empty() {
        return Some(-1);
    }
    for ip in ips {
        let rtt = icmp_single(ip).await;
        if rtt >= 0 {
            return Some(rtt);
        }
    }
    Some(-1)
}

async fn icmp_single(ip: IpAddr) -> i32 {
    #[cfg(target_os = "linux")]
    {
        let seq = ICMP_SEQ.fetch_add(1, Ordering::Relaxed);
        if let Ok(rtt) = linux_dgram_icmp(ip, seq).await {
            return rtt;
        }
    }
    ping_cli_rtt(ip).await
}

#[cfg(target_os = "linux")]
async fn linux_dgram_icmp(ip: IpAddr, seq: u16) -> Result<i32, ()> {
    use rustix::net::{ipproto, socket_with, AddressFamily, SocketFlags, SocketType};

    let (domain, proto, is_v6) = match ip {
        IpAddr::V4(_) => (AddressFamily::INET, ipproto::ICMP, false),
        IpAddr::V6(_) => (AddressFamily::INET6, ipproto::ICMPV6, true),
    };
    let fd = socket_with(
        domain,
        SocketType::DGRAM,
        SocketFlags::CLOEXEC | SocketFlags::NONBLOCK,
        Some(proto),
    )
    .map_err(|_| ())?;

    let std_sock = std::net::UdpSocket::from(fd);
    let sock = tokio::net::UdpSocket::from_std(std_sock).map_err(|_| ())?;
    sock.connect(SocketAddr::new(ip, 0)).await.map_err(|_| ())?;

    let pkt = build_icmp_echo_request(is_v6, 0, seq, &ICMP_ECHO_MAGIC);
    let started = std::time::Instant::now();
    sock.send(&pkt).await.map_err(|_| ())?;

    let recv_fut = async {
        let mut buf = [0u8; 128];
        loop {
            let n = sock.recv(&mut buf).await.map_err(|_| ())?;
            if parse_icmp_echo_reply(is_v6, &buf[..n], seq, &ICMP_ECHO_MAGIC) {
                return Ok(started.elapsed().as_millis().min(i32::MAX as u128) as i32);
            }
        }
    };

    match tokio::time::timeout(ICMP_DEADLINE, recv_fut).await {
        Ok(Ok(rtt)) => Ok(rtt),
        Ok(Err(())) | Err(_) => Ok(-1),
    }
}

async fn ping_cli_rtt(ip: IpAddr) -> i32 {
    let ip_str = ip.to_string();
    let mut cmd = build_ping_command(ip, &ip_str);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let started = std::time::Instant::now();
    let Ok(Ok(out)) = tokio::time::timeout(PING_CLI_DEADLINE, cmd.output()).await else {
        return -1;
    };
    if !out.status.success() {
        return -1;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    parse_ping_output(&text)
        .unwrap_or_else(|| started.elapsed().as_millis().min(i32::MAX as u128) as i32)
}

#[cfg(target_os = "linux")]
fn build_ping_command(_ip: IpAddr, ip_str: &str) -> Command {
    let mut cmd = Command::new("ping");
    cmd.args(["-n", "-c", "1", "-W", "1", ip_str]);
    cmd
}

#[cfg(target_os = "macos")]
fn build_ping_command(ip: IpAddr, ip_str: &str) -> Command {
    if ip.is_ipv4() {
        let mut cmd = Command::new("ping");
        cmd.args(["-n", "-c", "1", "-W", "1000", ip_str]);
        cmd
    } else {
        let mut cmd = Command::new("ping6");
        cmd.args(["-n", "-c", "1", ip_str]);
        cmd
    }
}

#[cfg(target_os = "freebsd")]
fn build_ping_command(ip: IpAddr, ip_str: &str) -> Command {
    if ip.is_ipv4() {
        let mut cmd = Command::new("ping");
        cmd.args(["-n", "-c", "1", "-W", "1000", ip_str]);
        cmd
    } else {
        let mut cmd = Command::new("ping6");
        cmd.args(["-n", "-c", "1", "-x", "1000", ip_str]);
        cmd
    }
}

#[cfg(windows)]
fn build_ping_command(_ip: IpAddr, ip_str: &str) -> Command {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new("ping");
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.args(["-n", "1", "-w", "1000", ip_str]);
    cmd
}

// ---- HTTP / HTTPS Probing + X.509 Expiration Scanner ----

#[derive(Debug, PartialEq, Eq)]
struct ParsedHttpUrl {
    tls: bool,
    host: String,
    host_header: String,
    port: u16,
    path: String,
}

fn parse_http_url(raw: &str) -> Option<ParsedHttpUrl> {
    let trimmed = raw.trim();
    if trimmed.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        return None;
    }
    let (scheme, rest) = trimmed.split_once("://")?;
    let tls = if scheme.eq_ignore_ascii_case("https") {
        true
    } else if scheme.eq_ignore_ascii_case("http") {
        false
    } else {
        return None;
    };
    let without_frag = rest.split('#').next().unwrap_or(rest);
    let (authority, path) = match without_frag.find(['/', '?']) {
        Some(idx) => {
            let tail = &without_frag[idx..];
            let p = if tail.starts_with('/') { tail.to_owned() } else { format!("/{tail}") };
            (&without_frag[..idx], p)
        }
        None => (without_frag, "/".to_owned()),
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }

    let default_port = if tls { 443 } else { 80 };
    let (host, port, host_header) = if let Some(after_open) = authority.strip_prefix('[') {
        let (v6, tail) = after_open.split_once(']')?;
        if v6.is_empty() {
            return None;
        }
        let port = if let Some(port_str) = tail.strip_prefix(':') {
            port_str.parse::<u16>().ok().filter(|&p| p > 0)?
        } else if tail.is_empty() {
            default_port
        } else {
            return None;
        };
        let hdr = if port == default_port { format!("[{v6}]") } else { format!("[{v6}]:{port}") };
        (v6.to_owned(), port, hdr)
    } else {
        match authority.rsplit_once(':') {
            Some((h, port_str)) if !h.is_empty() => {
                let port = port_str.parse::<u16>().ok().filter(|&p| p > 0)?;
                let hdr = if port == default_port { h.to_owned() } else { format!("{h}:{port}") };
                (h.to_owned(), port, hdr)
            }
            Some(_) => return None,
            None => (authority.to_owned(), default_port, authority.to_owned()),
        }
    };

    Some(ParsedHttpUrl { tls, host, host_header, port, path })
}

async fn http_probe(
    task: &PingTask,
    allow_private: bool,
    tls_cfg: &Arc<rustls::ClientConfig>,
) -> Option<PingResult> {
    let Some(parsed) = parse_http_url(&task.target) else {
        return Some(PingResult::failed(task.id));
    };

    let addrs: Vec<SocketAddr> = if let Ok(ip) = parsed.host.parse::<IpAddr>() {
        if !allow_private && !collect::is_public(ip) {
            return Some(PingResult::failed(task.id));
        }
        vec![SocketAddr::new(ip, parsed.port)]
    } else {
        let lookup = tokio::net::lookup_host((parsed.host.as_str(), parsed.port));
        let Ok(resolved) = tokio::time::timeout(HTTP_DNS_DEADLINE, lookup).await else {
            return None;
        };
        let Ok(iter) = resolved else {
            return Some(PingResult::failed(task.id));
        };
        iter.filter(|a| allow_private || collect::is_public(a.ip()))
            .take(MAX_PING_ADDRS)
            .collect()
    };

    if addrs.is_empty() {
        return Some(PingResult::failed(task.id));
    }

    let req_bytes = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: Lee-Probe/3.0\r\nAccept: */*\r\nConnection: close\r\n\r\n",
        parsed.path, parsed.host_header
    )
    .into_bytes();

    let mut last_result = PingResult::failed(task.id);
    for addr in addrs {
        let attempt = http_attempt(task, &parsed, addr, &req_bytes, tls_cfg);
        if let Ok(Some(res)) = tokio::time::timeout(HTTP_PROBE_DEADLINE, attempt).await {
            if res.latency_ms >= 0 || res.status_code.is_some() || res.cert_days.is_some() {
                return Some(res);
            }
            if res.chain_ok.is_some() || last_result.chain_ok.is_none() {
                last_result = res;
            }
        }
    }
    Some(last_result)
}

fn is_tls_cert_error(err: &std::io::Error) -> bool {
    err.get_ref()
        .and_then(|e| e.downcast_ref::<rustls::Error>())
        .is_some_and(|tls_err| {
            matches!(
                tls_err,
                rustls::Error::InvalidCertificate(_) | rustls::Error::NoCertificatesPresented
            )
        })
}

/// Evaluates whether the peer certificate chain presented during a verified TLS
/// handshake is self-sufficient (`certs.len() >= 2` with intermediate CA(s), or a
/// self-issued trusted root `issuer == subject`). Returns `false` when the server
/// sent a bare non-root leaf certificate without its intermediate CA chain.
pub fn peer_chain_complete(certs: &[CertificateDer<'_>]) -> bool {
    if certs.is_empty() {
        return false;
    }
    if certs.len() >= 2 {
        return true;
    }
    cert_is_self_issued(certs[0].as_ref())
}

async fn http_attempt(
    task: &PingTask,
    parsed: &ParsedHttpUrl,
    addr: SocketAddr,
    req_bytes: &[u8],
    tls_cfg: &Arc<rustls::ClientConfig>,
) -> Option<PingResult> {
    let started = std::time::Instant::now();
    let tcp = TcpStream::connect(addr).await.ok()?;

    if parsed.tls {
        let Ok(server_name) = ServerName::try_from(parsed.host.clone()) else {
            return Some(PingResult::failed(task.id));
        };
        let connector = TlsConnector::from(Arc::clone(tls_cfg));
        let mut tls_stream = match connector.connect(server_name, tcp).await {
            Ok(s) => s,
            Err(e) => {
                let mut failed = PingResult::failed(task.id);
                if is_tls_cert_error(&e) {
                    failed.chain_ok = Some(false);
                }
                return Some(failed);
            }
        };
        let certs = tls_stream.get_ref().1.peer_certificates();
        let cert_days = certs
            .and_then(|c| c.first())
            .and_then(|leaf| cert_remaining_days(leaf.as_ref()));
        let chain_ok = Some(certs.is_some_and(peer_chain_complete));

        Some(exchange_http(&mut tls_stream, req_bytes, started, task, cert_days, chain_ok).await)
    } else {
        let mut tcp = tcp;
        Some(exchange_http(&mut tcp, req_bytes, started, task, None, None).await)
    }
}

async fn exchange_http<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    req_bytes: &[u8],
    started: std::time::Instant,
    task: &PingTask,
    cert_days: Option<i64>,
    chain_ok: Option<bool>,
) -> PingResult {
    let fail_with = |status_code| PingResult {
        task_id: task.id,
        latency_ms: -1,
        jitter_ms: None,
        status_code,
        cert_days,
        chain_ok,
    };

    if stream.write_all(req_bytes).await.is_err() || stream.flush().await.is_err() {
        return fail_with(None);
    }

    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let Ok(n) = stream.read(&mut chunk).await else {
            return fail_with(None);
        };
        if n == 0 {
            break buf.len();
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return fail_with(None);
        }
    };

    let header_latency = started.elapsed().as_millis().min(i32::MAX as u128) as i32;
    let header_slice = &buf[..header_end];
    let Some(status) = parse_http_status(header_slice) else {
        return fail_with(None);
    };

    let code_ok = if task.expect_code > 0 {
        i32::from(status) == task.expect_code
    } else {
        (200..400).contains(&status)
    };

    let mut kw_ok = true;
    if !task.expect_keyword.is_empty() {
        let needle = task.expect_keyword.as_bytes();
        let is_chunked = is_chunked_encoding(header_slice);
        let mut body = Vec::with_capacity(buf.len().saturating_sub(header_end).min(MAX_BODY_BYTES));
        if header_end < buf.len() {
            let initial = &buf[header_end..];
            let take = initial.len().min(MAX_BODY_BYTES);
            body.extend_from_slice(&initial[..take]);
        }
        kw_ok = body_matches(&body, needle, is_chunked);
        while !kw_ok && body.len() < MAX_BODY_BYTES {
            let room = MAX_BODY_BYTES - body.len();
            let max_read = room.min(chunk.len());
            let Ok(n) = stream.read(&mut chunk[..max_read]).await else { break };
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
            kw_ok = body_matches(&body, needle, is_chunked);
        }
    }

    PingResult {
        task_id: task.id,
        latency_ms: if code_ok && kw_ok { header_latency } else { -1 },
        jitter_ms: None,
        status_code: Some(status),
        cert_days,
        chain_ok,
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
        return Some(pos + 4);
    }
    buf.windows(2).position(|w| w == b"\n\n").map(|pos| pos + 2)
}

pub fn parse_http_status(header: &[u8]) -> Option<u16> {
    let line_end = header.iter().position(|&b| b == b'\r' || b == b'\n').unwrap_or(header.len());
    let line = std::str::from_utf8(header.get(..line_end)?).ok()?;
    if !line.starts_with("HTTP/") {
        return None;
    }
    let code_str = line.split_ascii_whitespace().nth(1)?;
    if code_str.len() != 3 || !code_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let code = code_str.parse::<u16>().ok()?;
    (100..=599).contains(&code).then_some(code)
}

fn is_chunked_encoding(header: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(header) else { return false };
    text.lines().skip(1).any(|line| {
        let Some((k, v)) = line.split_once(':') else { return false };
        k.trim().eq_ignore_ascii_case("transfer-encoding")
            && v.split(',').any(|t| t.trim().eq_ignore_ascii_case("chunked"))
    })
}

fn body_matches(body: &[u8], needle: &[u8], is_chunked: bool) -> bool {
    if needle.is_empty() {
        return true;
    }
    if contains_subslice(body, needle) {
        return true;
    }
    if is_chunked {
        let decoded = decode_chunked_prefix(body);
        contains_subslice(&decoded, needle)
    } else {
        false
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.len() >= needle.len() && haystack.windows(needle.len()).any(|w| w == needle)
}

fn decode_chunked_prefix(mut input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    while !input.is_empty() {
        let Some(crlf) = input.windows(2).position(|w| w == b"\r\n") else { break };
        let size_hdr = std::str::from_utf8(&input[..crlf]).unwrap_or("");
        let hex_part = size_hdr.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(hex_part, 16) else { break };
        if chunk_len == 0 {
            break;
        }
        let data_start = crlf + 2;
        let available = input.len().saturating_sub(data_start);
        let take = chunk_len.min(available);
        if let Some(slice) = input.get(data_start..data_start + take) {
            out.extend_from_slice(slice);
        }
        if available < chunk_len + 2 {
            break;
        }
        input = &input[data_start + chunk_len + 2..];
    }
    out
}

// ---- Pure-Rust ASN.1 DER X.509 Certificate `notAfter` Scanner ----

fn cert_remaining_days(der: &[u8]) -> Option<i64> {
    let now_unix = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    let now_i64 = i64::try_from(now_unix).ok()?;
    cert_days_at(der, now_i64)
}

pub fn cert_days_at(der: &[u8], now_unix: i64) -> Option<i64> {
    let not_after = cert_not_after_unix(der)?;
    Some(not_after.saturating_sub(now_unix).div_euclid(86_400))
}

/// Returns `true` when an X.509 DER certificate's `issuer` Name matches its `subject` Name.
pub fn cert_is_self_issued(der: &[u8]) -> bool {
    let Some((0x30, cert_seq, _)) = read_der_tlv(der) else { return false };
    let Some((0x30, tbs_seq, _)) = read_der_tlv(cert_seq) else { return false };
    let Some((first_tag, _, after_first)) = read_der_tlv(tbs_seq) else { return false };
    let cursor = if first_tag == 0xa0 { after_first } else { tbs_seq };
    let Some((0x02, _, cursor)) = read_der_tlv(cursor) else { return false };
    let Some((0x30, _, cursor)) = read_der_tlv(cursor) else { return false };
    let Some((0x30, issuer_bytes, cursor)) = read_der_tlv(cursor) else { return false };
    let Some((0x30, _, cursor)) = read_der_tlv(cursor) else { return false };
    let Some((0x30, subject_bytes, _)) = read_der_tlv(cursor) else { return false };
    !issuer_bytes.is_empty() && issuer_bytes == subject_bytes
}

pub fn cert_not_after_unix(der: &[u8]) -> Option<i64> {
    let (tag_cert, cert_seq, _) = read_der_tlv(der)?;
    if tag_cert != 0x30 {
        return None;
    }
    let (tag_tbs, tbs_seq, _) = read_der_tlv(cert_seq)?;
    if tag_tbs != 0x30 {
        return None;
    }

    let (first_tag, _, after_first) = read_der_tlv(tbs_seq)?;
    let cursor = if first_tag == 0xa0 { after_first } else { tbs_seq };

    let (tag_serial, _, cursor) = read_der_tlv(cursor)?;
    if tag_serial != 0x02 {
        return None;
    }
    let (tag_sig, _, cursor) = read_der_tlv(cursor)?;
    if tag_sig != 0x30 {
        return None;
    }
    let (tag_issuer, _, cursor) = read_der_tlv(cursor)?;
    if tag_issuer != 0x30 {
        return None;
    }
    let (tag_validity, validity_seq, _) = read_der_tlv(cursor)?;
    if tag_validity != 0x30 {
        return None;
    }

    let (tag_nb, _, after_nb) = read_der_tlv(validity_seq)?;
    if tag_nb != 0x17 && tag_nb != 0x18 {
        return None;
    }
    let (tag_na, na_bytes, _) = read_der_tlv(after_nb)?;
    parse_asn1_time(tag_na, na_bytes)
}

fn read_der_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let &tag = input.first()?;
    if tag & 0x1f == 0x1f {
        return None;
    }
    let &len_byte = input.get(1)?;
    let (header_len, len) = if len_byte & 0x80 == 0 {
        (2usize, usize::from(len_byte))
    } else {
        let count = usize::from(len_byte & 0x7f);
        if count == 0 || count > 4 {
            return None;
        }
        let octets = input.get(2..2 + count)?;
        let mut len = 0usize;
        for &b in octets {
            len = (len << 8) | usize::from(b);
        }
        (2 + count, len)
    };
    let end = header_len.checked_add(len)?;
    Some((tag, input.get(header_len..end)?, input.get(end..)?))
}

fn parse_asn1_time(tag: u8, bytes: &[u8]) -> Option<i64> {
    let body = bytes.strip_suffix(b"Z")?;
    let digits = match body.iter().position(|&b| b == b'.') {
        Some(dot) if tag == 0x18 => body.get(..dot)?,
        Some(_) => return None,
        None => body,
    };

    let parse_2 = |slice: &[u8]| -> Option<u32> {
        let [a, b] = <[u8; 2]>::try_from(slice).ok()?;
        if !a.is_ascii_digit() || !b.is_ascii_digit() {
            return None;
        }
        Some(u32::from(a - b'0') * 10 + u32::from(b - b'0'))
    };

    let (year, rest) = match tag {
        0x17 => {
            let yy = i64::from(parse_2(digits.get(0..2)?)?);
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            (year, digits.get(2..)?)
        }
        0x18 => {
            let hi = i64::from(parse_2(digits.get(0..2)?)?);
            let lo = i64::from(parse_2(digits.get(2..4)?)?);
            (hi * 100 + lo, digits.get(4..)?)
        }
        _ => return None,
    };

    if rest.len() != 10 && rest.len() != 8 {
        return None;
    }
    let month = parse_2(rest.get(0..2)?)?;
    let day = parse_2(rest.get(2..4)?)?;
    let hour = parse_2(rest.get(4..6)?)?;
    let min = parse_2(rest.get(6..8)?)?;
    let sec = if rest.len() == 10 { parse_2(rest.get(8..10)?)? } else { 0 };

    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || min > 59
        || sec > 60
    {
        return None;
    }

    let days = days_from_civil(year, month, day);
    days.checked_mul(86_400)?
        .checked_add(i64::from(hour) * 3_600 + i64::from(min) * 60 + i64::from(sec))
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    const TEST_CERT_UTC_PEM: &[u8] = b"\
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

    const TEST_CERT_GEN_PEM: &[u8] = b"\
-----BEGIN CERTIFICATE-----
MIIBaDCCAQ6gAwIBAgICEAEwCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJbG9jYWxo
b3N0MCAXDTIwMDEwMTAwMDAwMFoYDzIwNTcwMTEyMTMwODI0WjAUMRIwEAYDVQQD
DAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQSsTF3OT1VGOjX
vCR7x14J3pBrnuKK8f0TV1ZUCeuOgO4Acn7RrKd1WvSIF051Wbp6xFBiN8rxMKek
NWGh5NKLo04wTDAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwDwYDVR0TAQH/
BAUwAwEB/zAdBgNVHQ4EFgQUs976JGqkegLR2RO0Sy6WGB/tgIkwCgYIKoZIzj0E
AwIDSAAwRQIgNwxy9iRr97pczShedEaQOv05GuStGwCZhk2WNAH09p4CIQDjSAQm
sfZaGAD+N7syXUIuw1/8yaZK1CdZjzzF+Krx4w==
-----END CERTIFICATE-----
";

    #[test]
    fn icmp_packet_builder_reply_validator_host_extractor_and_ping_cli_parser() {
        // Host extraction strips optional port while preserving bare IPv6 literals.
        assert_eq!(extract_icmp_host("203.0.113.1"), Some("203.0.113.1"));
        assert_eq!(extract_icmp_host("203.0.113.1:443"), Some("203.0.113.1"));
        assert_eq!(extract_icmp_host("example.com:8080"), Some("example.com"));
        assert_eq!(extract_icmp_host("2001:4860:4860::8888"), Some("2001:4860:4860::8888"));
        assert_eq!(extract_icmp_host("[2001:db8::1]:443"), Some("2001:db8::1"));
        assert_eq!(extract_icmp_host("icmp://1.1.1.1/"), Some("1.1.1.1"));
        assert!(extract_icmp_host("user@example.com").is_none());
        assert!(extract_icmp_host("").is_none());

        // RFC 1071 checksum over built Echo Request folds to 0 when verified over whole frame.
        let req4 = build_icmp_echo_request(false, 0x1234, 7, &ICMP_ECHO_MAGIC);
        assert_eq!(req4[0], 8);
        assert_eq!(icmp_checksum(&req4), 0, "valid checksum verifies to 0");

        // Simulated IPv4 Echo Reply (bare DGRAM and IPv4-header-prefixed) & IPv6 Echo Reply (129).
        let mut rep4 = req4;
        rep4[0] = 0; // Echo Reply
        assert!(parse_icmp_echo_reply(false, &rep4, 7, &ICMP_ECHO_MAGIC));
        assert!(!parse_icmp_echo_reply(false, &rep4, 8, &ICMP_ECHO_MAGIC), "wrong seq rejected");

        let mut ipv4_framed = vec![0x45u8; 20];
        ipv4_framed.extend_from_slice(&rep4);
        assert!(parse_icmp_echo_reply(false, &ipv4_framed, 7, &ICMP_ECHO_MAGIC));

        let mut rep6 = build_icmp_echo_request(true, 0, 42, &ICMP_ECHO_MAGIC);
        rep6[0] = 129;
        assert!(parse_icmp_echo_reply(true, &rep6, 42, &ICMP_ECHO_MAGIC));

        // Cross-OS / multi-locale `ping` output parser.
        assert_eq!(
            parse_ping_output("64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=14.6 ms\n"),
            Some(15)
        );
        assert_eq!(
            parse_ping_output("Reply from 127.0.0.1: bytes=32 time<1ms TTL=128\r\n"),
            Some(0)
        );
        assert_eq!(
            parse_ping_output("来自 223.5.5.5 的回复: 字节=32 时间=23ms TTL=116\r\n"),
            Some(23)
        );
        assert_eq!(
            parse_ping_output("来自 ::1 的回复: 时间<1ms\r\n"),
            Some(0)
        );
    }

    #[test]
    fn rfc3550_jitter_estimator_smooths_consecutive_samples_and_ignores_losses() {
        let mut est = JitterEstimator::default();
        assert_eq!(est.update(-1), None, "initial loss yields None");
        assert_eq!(est.update(20), None, "first successful sample primes prev_latency_ms");
        // Second sample: |52 - 20| = 32 -> jitter = 0 + (32 - 0)/16 = 2.0 -> Some(2).
        assert_eq!(est.update(52), Some(2));
        // Packet loss does not corrupt state and omits jitter_ms on the failed report.
        assert_eq!(est.update(-1), None);
        // Next sample compares against last good (52): |52 - 52| = 0 -> jitter = 2 - 2/16 = 1.875 -> Some(2).
        assert_eq!(est.update(52), Some(2));
        // Steady 52ms converges jitter down to 0.
        for _ in 0..60 {
            let _ = est.update(52);
        }
        assert_eq!(est.update(52), Some(0));
    }

    #[test]
    fn x509_der_parser_handles_utctime_generalizedtime_expired_and_malformed_inputs() {
        let cert_utc = CertificateDer::from_pem_slice(TEST_CERT_UTC_PEM).unwrap();
        let cert_gen = CertificateDer::from_pem_slice(TEST_CERT_GEN_PEM).unwrap();

        assert_eq!(cert_not_after_unix(cert_utc.as_ref()), Some(2_111_490_504));
        assert_eq!(cert_not_after_unix(cert_gen.as_ref()), Some(2_746_530_504));

        assert_eq!(cert_days_at(cert_utc.as_ref(), 2_111_490_504 - 68 * 86_400 - 3600), Some(68));
        assert_eq!(cert_days_at(cert_utc.as_ref(), 2_111_490_504 + 1), Some(-1));
        assert_eq!(cert_days_at(cert_utc.as_ref(), 2_111_490_504 + 2 * 86_400 + 10), Some(-3));

        assert_eq!(parse_asn1_time(0x17, b"700101000000Z"), Some(0));
        assert_eq!(parse_asn1_time(0x18, b"20240229120000Z"), Some(1_709_208_000));
        assert_eq!(parse_asn1_time(0x18, b"20230229120000Z"), None, "2023 is not a leap year");

        for cut in 0..cert_utc.as_ref().len().min(64) {
            let _ = cert_not_after_unix(&cert_utc.as_ref()[..cut]);
        }
        assert_eq!(cert_not_after_unix(&[]), None);
        assert_eq!(cert_not_after_unix(&[0x30, 0x80, 0x00, 0x00]), None, "indefinite length rejected");
    }

    #[test]
    fn http_url_and_status_parsers_validate_edge_cases() {
        let u = parse_http_url("https://example.com:8443/api/health?x=1#top").unwrap();
        assert!(u.tls);
        assert_eq!(u.host, "example.com");
        assert_eq!(u.host_header, "example.com:8443");
        assert_eq!(u.port, 8443);
        assert_eq!(u.path, "/api/health?x=1");

        let v6 = parse_http_url("http://[2001:db8::1]/").unwrap();
        assert!(!v6.tls && v6.host == "2001:db8::1" && v6.host_header == "[2001:db8::1]" && v6.port == 80);

        assert!(parse_http_url("http://user@example.com/").is_none());
        assert!(parse_http_url("http://example.com/\r\nX-Injected: 1").is_none());
        assert!(parse_http_url("ftp://example.com/").is_none());

        assert_eq!(parse_http_status(b"HTTP/1.1 204 No Content\r\nServer: x\r\n\r\n"), Some(204));
        assert_eq!(parse_http_status(b"HTTP/1.0 503 Service Unavailable\r\n\r\n"), Some(503));
        assert_eq!(parse_http_status(b"NOT_HTTP 200 OK\r\n\r\n"), None);
        assert_eq!(parse_http_status(b"HTTP/1.1 999 Bad\r\n\r\n"), None);

        let chunked = b"3\r\nhel\r\n6\r\nlo-lee\r\n0\r\n\r\n";
        assert!(body_matches(chunked, b"hello-lee", true));
    }

    #[tokio::test]
    async fn private_ip_targets_are_blocked_by_default_and_allowed_with_flag() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { while listener.accept().await.is_ok() {} });

        assert_eq!(tcp_ping(&addr.to_string(), false).await, Some(-1), "loopback blocked by default");
        assert!(tcp_ping(&addr.to_string(), true).await.unwrap() >= 0, "allowed when flag set");
        assert_eq!(tcp_ping("10.0.0.1:80", false).await, Some(-1));
        assert_eq!(tcp_ping("169.254.169.254:80", false).await, Some(-1));

        // ICMP enforces the exact same SSRF private-IP block by default, and succeeds on loopback when allowed.
        assert_eq!(icmp_ping("127.0.0.1", false).await, Some(-1));
        assert_eq!(icmp_ping("10.0.0.1", false).await, Some(-1));
        assert!(icmp_ping("127.0.0.1:443", true).await.unwrap() >= 0);
    }

    #[tokio::test]
    async fn http_and_https_probes_report_status_keyword_and_cert_days() {
        let _ = rustls::crypto::ring::default_provider().install_default();

        // 1. Plain HTTP server testing expect_code and expect_keyword.
        let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_addr = http_listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = http_listener.accept().await {
                let mut req = [0u8; 512];
                let n = s.read(&mut req).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&req[..n]);
                let resp = if req_str.starts_with("GET /500 ") {
                    &b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 5\r\n\r\nfault"[..]
                } else {
                    &b"HTTP/1.1 200 OK\r\nContent-Length: 14\r\n\r\nstatus=healthy"[..]
                };
                let _ = s.write_all(resp).await;
            }
        });

        let mut root_store = rustls::RootCertStore::empty();
        let ca_cert = CertificateDer::from_pem_slice(
            b"-----BEGIN CERTIFICATE-----\n\
MIIBhzCCAS2gAwIBAgIUWiFVBT4cWbTSfuG9rtgfqIPKHSYwCgYIKoZIzj0EAwIw\n\
ETEPMA0GA1UEAwwGVGVzdENBMB4XDTI2MTIwMTE0NDQ1MVoXDTQ2MTEyNjE0NDQ1\n\
MVowETEPMA0GA1UEAwwGVGVzdENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n\
g+I8yzfddeYsb0d+wGUU9UFF6pD4kzzM/df91SSSOPYSQXeOrK2U8vpCijMoa6c2\n\
o353s6xJf8z5N5XRs/75MKNjMGEwHQYDVR0OBBYEFIGZFS+9CUqKi6zYWvaJqZiJ\n\
HFYqMB8GA1UdIwQYMBaAFIGZFS+9CUqKi6zYWvaJqZiJHFYqMA8GA1UdEwEB/wQF\n\
MAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMCA0gAMEUCIFCCeMFDGqpx\n\
IanTT9v9izDA8ghw/++XCW+xXEzwEG6YAiEA+bJD4wiQgXdUE04ebjHd9wivtY43\n\
fmnA/nslrOwEVUw=\n\
-----END CERTIFICATE-----\n",
        )
        .unwrap();
        root_store.add(ca_cert).unwrap();
        let client_cfg = Arc::new(
            rustls::ClientConfig::builder().with_root_certificates(root_store).with_no_client_auth(),
        );

        let base_task = PingTask {
            id: 7,
            target: format!("http://{http_addr}/ok"),
            interval: 60,
            kind: "http".into(),
            expect_code: 0,
            expect_keyword: "healthy".into(),
        };
        assert_eq!(execute_probe(&base_task, false, &client_cfg).await.unwrap().latency_ms, -1);

        let ok_res = execute_probe(&base_task, true, &client_cfg).await.unwrap();
        assert!(ok_res.latency_ms >= 0);
        assert_eq!(ok_res.status_code, Some(200));
        assert_eq!(ok_res.cert_days, None);
        assert_eq!(ok_res.chain_ok, None, "plain HTTP must omit chain_ok");

        let bad_kw = PingTask { expect_keyword: "missing-word".into(), ..base_task.clone() };
        let kw_res = execute_probe(&bad_kw, true, &client_cfg).await.unwrap();
        assert_eq!(kw_res.latency_ms, -1);
        assert_eq!(kw_res.status_code, Some(200));

        let err_route =
            PingTask { target: format!("http://{http_addr}/500"), expect_keyword: String::new(), ..base_task };
        let res_default = execute_probe(&err_route, true, &client_cfg).await.unwrap();
        assert_eq!(res_default.latency_ms, -1);
        assert_eq!(res_default.status_code, Some(500));

        let res_500 =
            execute_probe(&PingTask { expect_code: 500, ..err_route }, true, &client_cfg).await.unwrap();
        assert!(res_500.latency_ms >= 0);
        assert_eq!(res_500.status_code, Some(500));

        // 2. HTTPS server with TLS handshake + leaf certificate `cert_days` extraction.
        let srv_cert = CertificateDer::from_pem_slice(
            b"-----BEGIN CERTIFICATE-----\n\
MIIBujCCAWCgAwIBAgIUFneQ1KuZ6FGyh8Wo5NH7layBSwUwCgYIKoZIzj0EAwIw\n\
ETEPMA0GA1UEAwwGVGVzdENBMB4XDTI2MTIwMTE0NDQ1MVoXDTM2MTEyODE0NDQ1\n\
MVowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcD\n\
QgAEj/A+bLdYCxFSt7H6V7xumuNZEtVmMnWgEx8+wg8mD0kq70dBJnUhGk5OqdCe\n\
6RZUwaVF3SSNfbVu8DWKYyyXd6OBkjCBjzAMBgNVHRMBAf8EAjAAMA4GA1UdDwEB\n\
/wQEAwIHgDATBgNVHSUEDDAKBggrBgEFBQcDATAaBgNVHREEEzARgglsb2NhbGhv\n\
c3SHBH8AAAEwHQYDVR0OBBYEFApJMWIKu17ikI83J8uuiw1J2eYJMB8GA1UdIwQY\n\
MBaAFIGZFS+9CUqKi6zYWvaJqZiJHFYqMAoGCCqGSM49BAMCA0gAMEUCICY9dQDI\n\
I9RBTwYi4LR5m/GHUPn1Bh11Sena8sAv+Z0IAiEA2Tcnw1v+yz7P+Sof6j+3E+VY\n\
HNXCIH3noDzEfjEeWQE=\n\
-----END CERTIFICATE-----\n",
        )
        .unwrap();
        let key = PrivateKeyDer::from_pem_slice(
            b"-----BEGIN PRIVATE KEY-----\n\
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgScy8bIoUO7V/A2u6\n\
EmBz1n8qvcjqeH+GM9712AMRvOShRANCAASP8D5st1gLEVK3sfpXvG6a41kS1WYy\n\
daATHz7CDyYPSSrvR0EmdSEaTk6p0J7pFlTBpUXdJI19tW7wNYpjLJd3\n\
-----END PRIVATE KEY-----\n",
        )
        .unwrap();
        let server_cfg = Arc::new(
            rustls::ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(vec![srv_cert.clone()], key)
                .unwrap(),
        );
        let acceptor = TlsAcceptor::from(server_cfg);
        let tls_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tls_addr = tls_listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = tls_listener.accept().await {
                let acc = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut tls) = acc.accept(tcp).await {
                        let mut req = [0u8; 512];
                        let _ = tls.read(&mut req).await;
                        let _ = tls
                            .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 9\r\n\r\ntls-ready")
                            .await;
                        let _ = tls.shutdown().await;
                    }
                });
            }
        });

        let https_task = PingTask {
            id: 42,
            target: format!("https://{tls_addr}/probe"),
            interval: 60,
            kind: "http".into(),
            expect_code: 201,
            expect_keyword: "tls-ready".into(),
        };
        let tls_res = execute_probe(&https_task, true, &client_cfg).await.unwrap();
        assert!(tls_res.latency_ms >= 0);
        assert_eq!(tls_res.status_code, Some(201));
        assert!(tls_res.cert_days.is_some(), "HTTPS probe must extract cert_days from peer leaf cert");
        // Single non-self-signed leaf (`issuer != subject`) without intermediate chain sets `chain_ok = Some(false)`.
        assert_eq!(tls_res.chain_ok, Some(false));

        let https_mismatch = PingTask { expect_code: 200, ..https_task.clone() };
        let mismatch_res = execute_probe(&https_mismatch, true, &client_cfg).await.unwrap();
        assert_eq!(mismatch_res.latency_ms, -1);
        assert_eq!(mismatch_res.status_code, Some(201));
        assert_eq!(mismatch_res.cert_days, tls_res.cert_days);
        assert_eq!(mismatch_res.chain_ok, Some(false));

        // 3. Untrusted client root store fails strict TLS handshake with `chain_ok == Some(false)`.
        let empty_client_cfg = Arc::new(
            rustls::ClientConfig::builder()
                .with_root_certificates(rustls::RootCertStore::empty())
                .with_no_client_auth(),
        );
        let untrusted_res = execute_probe(&https_task, true, &empty_client_cfg).await.unwrap();
        assert_eq!(untrusted_res.latency_ms, -1);
        assert_eq!(untrusted_res.chain_ok, Some(false));

        // 4. Full certificate chain (`[leaf, ca]`) reports `chain_ok == Some(true)`, and self-signed check works.
        let ca_for_chain = CertificateDer::from_pem_slice(TEST_CERT_UTC_PEM).unwrap();
        assert!(cert_is_self_issued(ca_for_chain.as_ref()));
        assert!(!cert_is_self_issued(srv_cert.as_ref()));
        assert!(peer_chain_complete(std::slice::from_ref(&ca_for_chain)));
        assert!(!peer_chain_complete(std::slice::from_ref(&srv_cert)));
        assert!(peer_chain_complete(&[srv_cert, ca_for_chain]));
    }
}
