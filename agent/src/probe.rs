//! TCP, HTTP, and HTTPS service probing plus zero-dependency ASN.1 DER X.509
//! certificate `notAfter` expiration inspection.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

use crate::collect;

/// Ceiling on concurrent probe loops enforced by the agent regardless of hub frames.
pub const MAX_PING_TASKS: usize = 64;

/// Deadline for a single TCP SYN handshake, strictly below Linux's 1 s initial RTO.
pub const HANDSHAKE_DEADLINE: Duration = Duration::from_millis(900);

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
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cert_days: Option<i64>,
}

impl PingResult {
    fn failed(task_id: i64) -> Self {
        Self { task_id, latency_ms: -1, status_code: None, cert_days: None }
    }
}

/// Runs one probe round (`tcp` or `http`), returning `None` only when DNS name
/// resolution overruns its deadline so slow resolvers omit samples instead of
/// recording artificial packet loss.
pub async fn execute_probe(
    task: &PingTask,
    allow_private: bool,
    tls_cfg: &Arc<rustls::ClientConfig>,
) -> Option<PingResult> {
    if task.kind.eq_ignore_ascii_case("http") || task.kind.eq_ignore_ascii_case("https") {
        http_probe(task, allow_private, tls_cfg).await
    } else {
        let latency = tcp_ping(&task.target, allow_private).await?;
        Some(PingResult { task_id: task.id, latency_ms: latency, status_code: None, cert_days: None })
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
    // Strip optional URL fragment before splitting authority and request-target.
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
        "GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: Lee-Probe/2.0\r\nAccept: */*\r\nConnection: close\r\n\r\n",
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
            last_result = res;
        }
    }
    Some(last_result)
}

/// Returns `Some(PingResult)` once the TCP connection (or further) produced an
/// outcome; returns `None` if the initial TCP connect itself failed so the
/// caller can fall back to the next resolved address.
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
        let Ok(mut tls_stream) = connector.connect(server_name, tcp).await else {
            return Some(PingResult::failed(task.id));
        };
        let cert_days = tls_stream
            .get_ref()
            .1
            .peer_certificates()
            .and_then(|certs| certs.first())
            .and_then(|leaf| cert_remaining_days(leaf.as_ref()));

        Some(exchange_http(&mut tls_stream, req_bytes, started, task, cert_days).await)
    } else {
        let mut tcp = tcp;
        Some(exchange_http(&mut tcp, req_bytes, started, task, None).await)
    }
}

async fn exchange_http<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    req_bytes: &[u8],
    started: std::time::Instant,
    task: &PingTask,
    cert_days: Option<i64>,
) -> PingResult {
    let fail_with = |status_code| PingResult { task_id: task.id, latency_ms: -1, status_code, cert_days };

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
            // EOF before `\r\n\r\n`: check if a bare status line arrived anyway.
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
        status_code: Some(status),
        cert_days,
    }
}

/// Returns the byte offset immediately after `\r\n\r\n` (or `\n\n`).
fn find_header_end(buf: &[u8]) -> Option<usize> {
    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
        return Some(pos + 4);
    }
    buf.windows(2).position(|w| w == b"\n\n").map(|pos| pos + 2)
}

/// Extracts the 3-digit HTTP status code from the response status line.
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

/// Best-effort HTTP/1.1 chunked body assembler so keywords split across chunk
/// boundaries still match cleanly.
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

/// Parses an X.509 DER `Certificate -> TBSCertificate -> Validity -> notAfter`
/// (supporting both `UTCTime` `0x17` and `GeneralizedTime` `0x18`) into a UTC
/// Unix timestamp in seconds. Zero `unwrap` or slice panics on malformed bytes.
pub fn cert_not_after_unix(der: &[u8]) -> Option<i64> {
    let (tag_cert, cert_seq, _) = read_der_tlv(der)?;
    if tag_cert != 0x30 {
        return None;
    }
    let (tag_tbs, tbs_seq, _) = read_der_tlv(cert_seq)?;
    if tag_tbs != 0x30 {
        return None;
    }

    // Optional `[0] EXPLICIT Version` (tag 0xA0) precedes `serialNumber` (tag 0x02) in v2/v3 certs.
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
    // Strip optional fractional seconds (`.fff`) allowed in GeneralizedTime.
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
        // RFC 5280 §4.1.2.5.1 UTCTime: YY >= 50 -> 19YY, YY < 50 -> 20YY.
        0x17 => {
            let yy = i64::from(parse_2(digits.get(0..2)?)?);
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            (year, digits.get(2..)?)
        }
        // RFC 5280 §4.1.2.5.2 GeneralizedTime: YYYYMMDDHHMMSSZ.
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

/// Howard Hinnant's proleptic Gregorian days-since-1970-01-01 algorithm.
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

    // Self-signed P-256 test certificates generated with OpenSSL for ASN.1 parser tests:
    // notBefore = 2020-01-01 00:00:00Z, SAN = DNS:localhost, IP:127.0.0.1.

    // notAfter = Nov 28 13:08:24 2036 GMT (Unix 2111490504, UTCTime 0x17)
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

    // notAfter = Jan 12 13:08:24 2057 GMT (Unix 2746530504, GeneralizedTime 0x18)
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
    fn x509_der_parser_handles_utctime_generalizedtime_expired_and_malformed_inputs() {
        let cert_utc = CertificateDer::from_pem_slice(TEST_CERT_UTC_PEM).unwrap();
        let cert_gen = CertificateDer::from_pem_slice(TEST_CERT_GEN_PEM).unwrap();

        assert_eq!(cert_not_after_unix(cert_utc.as_ref()), Some(2_111_490_504));
        assert_eq!(cert_not_after_unix(cert_gen.as_ref()), Some(2_746_530_504));

        // Exact remaining days calculation (including negative days when expired).
        assert_eq!(cert_days_at(cert_utc.as_ref(), 2_111_490_504 - 68 * 86_400 - 3600), Some(68));
        assert_eq!(cert_days_at(cert_utc.as_ref(), 2_111_490_504 + 1), Some(-1));
        assert_eq!(cert_days_at(cert_utc.as_ref(), 2_111_490_504 + 2 * 86_400 + 10), Some(-3));

        // Epoch & leap-year boundaries.
        assert_eq!(parse_asn1_time(0x17, b"700101000000Z"), Some(0));
        assert_eq!(parse_asn1_time(0x18, b"20240229120000Z"), Some(1_709_208_000));
        assert_eq!(parse_asn1_time(0x18, b"20230229120000Z"), None, "2023 is not a leap year");

        // Truncated / malformed DER never panics and returns None.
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

        // Reject userinfo, control chars, unsupported schemes.
        assert!(parse_http_url("http://user@example.com/").is_none());
        assert!(parse_http_url("http://example.com/\r\nX-Injected: 1").is_none());
        assert!(parse_http_url("ftp://example.com/").is_none());

        assert_eq!(parse_http_status(b"HTTP/1.1 204 No Content\r\nServer: x\r\n\r\n"), Some(204));
        assert_eq!(parse_http_status(b"HTTP/1.0 503 Service Unavailable\r\n\r\n"), Some(503));
        assert_eq!(parse_http_status(b"NOT_HTTP 200 OK\r\n\r\n"), None);
        assert_eq!(parse_http_status(b"HTTP/1.1 999 Bad\r\n\r\n"), None);

        // Chunked body reassembly across boundary.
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

        // Blocked without allow_private.
        let base_task = PingTask {
            id: 7,
            target: format!("http://{http_addr}/ok"),
            interval: 60,
            kind: "http".into(),
            expect_code: 0,
            expect_keyword: "healthy".into(),
        };
        assert_eq!(execute_probe(&base_task, false, &client_cfg).await.unwrap().latency_ms, -1);

        // Passes status (200 in 200..400) + keyword.
        let ok_res = execute_probe(&base_task, true, &client_cfg).await.unwrap();
        assert!(ok_res.latency_ms >= 0);
        assert_eq!(ok_res.status_code, Some(200));
        assert_eq!(ok_res.cert_days, None);

        // Keyword mismatch sets latency_ms = -1 while preserving status_code = Some(200).
        let bad_kw = PingTask { expect_keyword: "missing-word".into(), ..base_task.clone() };
        let kw_res = execute_probe(&bad_kw, true, &client_cfg).await.unwrap();
        assert_eq!(kw_res.latency_ms, -1);
        assert_eq!(kw_res.status_code, Some(200));

        // 500 fails default 200..400, but passes when expect_code == 500.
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
                .with_single_cert(vec![srv_cert], key)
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

        // Even when expect_code fails on HTTPS, both status_code and cert_days are preserved.
        let https_mismatch = PingTask { expect_code: 200, ..https_task };
        let mismatch_res = execute_probe(&https_mismatch, true, &client_cfg).await.unwrap();
        assert_eq!(mismatch_res.latency_ms, -1);
        assert_eq!(mismatch_res.status_code, Some(201));
        assert_eq!(mismatch_res.cert_days, tls_res.cert_days);
    }
}
