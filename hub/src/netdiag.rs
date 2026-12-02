//! Network diagnosis, RFC 1035 raw UDP DNS/DNSBL client, and RDAP/TLS/DNS
//! domain watch engine (v5.0 B5 & B6).
//!
//! Zero external DNS or X.509 crates: builds and parses RFC 1035 UDP packets
//! directly, inspects TLS 1.2 handshake certificate chains + X.509 ASN.1 DER
//! validity timestamps, and queries `https://rdap.org/domain/<domain>` for
//! registrar expiration dates.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, NaiveDateTime, TimeZone, Utc};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};

use crate::api::{answer, err, App, BodyResult, Shared};
use crate::auth::{Admin, ViewerUser};
use crate::db::{DomainWatchCheckResult, DomainWatchInput, DomainWatchRow, Node, ProbeDiagSummary};

pub const DNS_TYPE_A: u16 = 1;
pub const DNS_TYPE_AAAA: u16 = 28;

const DNS_RESOLVERS: [&str; 2] = ["1.1.1.1:53", "8.8.8.8:53"];
const DNS_TIMEOUT: Duration = Duration::from_millis(2500);

const RBL_PROVIDERS: [(&str, &str); 3] = [
    ("zen.spamhaus.org", "Spamhaus"),
    ("bl.spamcop.net", "SpamCop"),
    ("b.barracudacentral.org", "Barracuda"),
];

/// Computes the 3-state network blockage diagnosis for `NodeView`:
/// - `""`: healthy, unconfigured, or muted
/// - `"port_blocked"`: agent online & ICMP probes answer, while all TCP/HTTP probes fail (100% loss)
/// - `"ip_blocked"`: agent online to Hub, while all assigned probes (>= 2) experience 100% loss
/// - `"true_down"`: agent confirmed offline past grace window (`down_since > 0`)
pub fn diagnose_node(
    online: bool,
    last_seen: i64,
    down_since: i64,
    mute_until: i64,
    now: i64,
    probes: Option<ProbeDiagSummary>,
) -> &'static str {
    if last_seen <= 0 || mute_until > now {
        return "";
    }
    if online {
        let Some(p) = probes else {
            return "";
        };
        if p.icmp_ok > 0 && p.tcp_http_total > 0 && p.tcp_http_dead == p.tcp_http_total {
            return "port_blocked";
        }
        if p.total >= 2 && p.dead == p.total {
            return "ip_blocked";
        }
        ""
    } else if down_since > 0 {
        "true_down"
    } else {
        ""
    }
}

pub fn parse_rbl_hits(csv: &str) -> Vec<String> {
    if csv.is_empty() {
        return Vec::new();
    }
    csv.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

pub fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_broadcast()
        && !ip.is_documentation()
        && !ip.is_unspecified()
        && !(o[0] == 100 && (o[1] & 0xc0) == 64)
        && !(o[0] == 198 && (o[1] == 18 || o[1] == 19))
        && o[0] < 224
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_public_ipv4(mapped);
            }
            let seg = v6.segments();
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && (seg[0] & 0xfe00) != 0xfc00 // fc00::/7 unique local
                && (seg[0] & 0xffc0) != 0xfe80 // fe80::/10 link-local
                && !(seg[0] == 0x2001 && seg[1] == 0x0db8) // documentation
        }
    }
}

pub fn node_public_ipv4(node: &Node) -> Option<Ipv4Addr> {
    for cand in [&node.ipv4_pin, &node.ipv4, &node.ip, &node.ip_other] {
        let trimmed = cand.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(v4) = trimmed.parse::<Ipv4Addr>() {
            if is_public_ipv4(v4) {
                return Some(v4);
            }
        }
    }
    None
}

// ---- Raw UDP RFC 1035 DNS Codec & Client ----

pub fn build_dns_query(tx_id: u16, qname: &str, qtype: u16) -> Result<Vec<u8>> {
    let name = qname.trim().trim_end_matches('.');
    if name.is_empty() || name.len() > 253 {
        bail!("invalid DNS query name length");
    }
    let mut pkt = Vec::with_capacity(64);
    pkt.extend_from_slice(&tx_id.to_be_bytes());
    pkt.extend_from_slice(&[0x01, 0x00]); // RD = 1
    pkt.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT = 1
    pkt.extend_from_slice(&0u16.to_be_bytes()); // ANCOUNT = 0
    pkt.extend_from_slice(&0u16.to_be_bytes()); // NSCOUNT = 0
    pkt.extend_from_slice(&0u16.to_be_bytes()); // ARCOUNT = 0

    for label in name.split('.') {
        if label.is_empty() || label.len() > 63 {
            bail!("invalid DNS label length");
        }
        if !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
            bail!("invalid character in DNS label");
        }
        pkt.push(label.len() as u8);
        for b in label.bytes() {
            pkt.push(b.to_ascii_lowercase());
        }
    }
    pkt.push(0x00);
    pkt.extend_from_slice(&qtype.to_be_bytes());
    pkt.extend_from_slice(&1u16.to_be_bytes()); // QCLASS = IN
    Ok(pkt)
}

fn skip_dns_name(pkt: &[u8], mut pos: usize) -> Result<usize> {
    let mut steps = 0usize;
    loop {
        if pos >= pkt.len() || steps > 128 {
            bail!("truncated or cyclic DNS name");
        }
        let len = pkt[pos];
        if len == 0 {
            return Ok(pos + 1);
        }
        if (len & 0xc0) == 0xc0 {
            if pos + 1 >= pkt.len() {
                bail!("truncated DNS compression pointer");
            }
            let target = (((len & 0x3f) as usize) << 8) | (pkt[pos + 1] as usize);
            if target >= pkt.len() {
                bail!("out-of-bounds DNS compression pointer");
            }
            return Ok(pos + 2);
        }
        if (len & 0xc0) != 0 {
            bail!("unsupported DNS label header");
        }
        let next = pos + 1 + (len as usize);
        if next > pkt.len() {
            bail!("DNS label exceeds packet");
        }
        pos = next;
        steps += 1;
    }
}

pub fn parse_dns_response(pkt: &[u8], expected_tx_id: u16, want_qtype: u16) -> Result<Vec<IpAddr>> {
    if pkt.len() < 12 {
        bail!("DNS packet shorter than 12-byte header");
    }
    let tx_id = u16::from_be_bytes([pkt[0], pkt[1]]);
    if tx_id != expected_tx_id {
        bail!("DNS transaction ID mismatch");
    }
    if (pkt[2] & 0x80) == 0 {
        bail!("DNS packet is not a response");
    }
    let rcode = pkt[3] & 0x0f;
    if rcode == 3 {
        // NXDOMAIN -> domain or RBL entry does not exist.
        return Ok(Vec::new());
    }
    if rcode != 0 {
        bail!("DNS error rcode={rcode}");
    }
    let qdcount = u16::from_be_bytes([pkt[4], pkt[5]]) as usize;
    let ancount = u16::from_be_bytes([pkt[6], pkt[7]]) as usize;
    if qdcount > 16 || ancount > 64 {
        bail!("excessive DNS record counts");
    }
    let mut pos = 12usize;
    for _ in 0..qdcount {
        pos = skip_dns_name(pkt, pos)?;
        if pos + 4 > pkt.len() {
            bail!("truncated DNS question");
        }
        pos += 4;
    }
    let mut out = Vec::new();
    for _ in 0..ancount {
        pos = skip_dns_name(pkt, pos)?;
        if pos + 10 > pkt.len() {
            bail!("truncated DNS resource record header");
        }
        let rtype = u16::from_be_bytes([pkt[pos], pkt[pos + 1]]);
        let rclass = u16::from_be_bytes([pkt[pos + 2], pkt[pos + 3]]);
        let rdlen = u16::from_be_bytes([pkt[pos + 8], pkt[pos + 9]]) as usize;
        pos += 10;
        if pos + rdlen > pkt.len() {
            bail!("truncated DNS RDATA");
        }
        if rclass == 1 && rtype == want_qtype {
            if want_qtype == DNS_TYPE_A && rdlen == 4 {
                out.push(IpAddr::V4(Ipv4Addr::new(
                    pkt[pos],
                    pkt[pos + 1],
                    pkt[pos + 2],
                    pkt[pos + 3],
                )));
            } else if want_qtype == DNS_TYPE_AAAA && rdlen == 16 {
                let mut raw = [0u8; 16];
                raw.copy_from_slice(&pkt[pos..pos + 16]);
                out.push(IpAddr::V6(Ipv6Addr::from(raw)));
            }
        }
        pos += rdlen;
    }
    Ok(out)
}

pub async fn udp_dns_query(qname: &str, qtype: u16) -> Result<Vec<IpAddr>> {
    let tx_id: u16 = rand::random();
    let query = build_dns_query(tx_id, qname, qtype)?;
    let mut last_err = anyhow!("no DNS resolvers configured");

    for resolver in DNS_RESOLVERS {
        let target: SocketAddr = match resolver.parse() {
            Ok(a) => a,
            Err(e) => {
                last_err = e.into();
                continue;
            }
        };
        let attempt = tokio::time::timeout(DNS_TIMEOUT, async {
            let sock = UdpSocket::bind("0.0.0.0:0").await?;
            sock.connect(target).await?;
            sock.send(&query).await?;
            let mut buf = [0u8; 1500];
            let n = sock.recv(&mut buf).await?;
            parse_dns_response(&buf[..n], tx_id, qtype)
        })
        .await;
        match attempt {
            Ok(Ok(ips)) => return Ok(ips),
            Ok(Err(e)) => last_err = e,
            Err(_) => last_err = anyhow!("DNS query timeout to {resolver}"),
        }
    }
    Err(last_err)
}

/// Checks `ip` against major DNSBL zones (`127.0.0.x` listing codes, filtering
/// out open-resolver refusal codes such as `127.255.255.*`).
pub async fn check_ipv4_rbl(ip: Ipv4Addr) -> Vec<String> {
    if !is_public_ipv4(ip) {
        return Vec::new();
    }
    let o = ip.octets();
    let rev = format!("{}.{}.{}.{}", o[3], o[2], o[1], o[0]);
    let mut hits = Vec::new();
    for (zone, label) in RBL_PROVIDERS {
        let qname = format!("{rev}.{zone}");
        if let Ok(ips) = udp_dns_query(&qname, DNS_TYPE_A).await {
            let listed = ips.iter().any(|ans| match ans {
                IpAddr::V4(v4) => {
                    let a = v4.octets();
                    a[0] == 127 && a[1] == 0 && a[3] >= 2
                }
                IpAddr::V6(_) => false,
            });
            if listed {
                hits.push(label.to_owned());
            }
        }
    }
    hits
}

pub async fn run_node_rbl_check(app: &Shared, node: &Node) -> Result<(Option<Ipv4Addr>, Vec<String>, i64)> {
    let now = Utc::now().timestamp();
    let Some(ip) = node_public_ipv4(node) else {
        app.db.set_node_rbl(node.id, "", now)?;
        app.bust_snapshot();
        return Ok((None, Vec::new(), now));
    };
    let prev_hits: HashSet<String> = parse_rbl_hits(&node.rbl_hits).into_iter().collect();
    let hits = check_ipv4_rbl(ip).await;
    let csv = hits.join(",");
    app.db.set_node_rbl(node.id, &csv, now)?;
    if csv != node.rbl_hits {
        app.bust_snapshot();
    }
    let new_hits: Vec<&str> = hits
        .iter()
        .map(String::as_str)
        .filter(|h| !prev_hits.contains(*h))
        .collect();
    if !new_hits.is_empty()
        && node.mute_until <= now
        && app.db.get("notify_rbl").as_deref() != Some("off")
    {
        crate::notify::emit(
            app,
            "rbl",
            &node.name,
            &node.group,
            format!("🚨 IP 黑名单告警：{} 命中 RBL", node.name),
            format!("节点公网 IP {ip} 被列入黑名单：{}", hits.join("、")),
        );
    }
    Ok((Some(ip), hits, now))
}

pub async fn sweep_rbl(app: &Shared) {
    if app.db.get("rbl_enable").as_deref() != Some("on") {
        return;
    }
    let Ok(nodes) = app.db.nodes() else { return };
    let now = Utc::now().timestamp();
    for node in nodes {
        if now.saturating_sub(node.rbl_checked_at) < 6 * 3_600 {
            continue;
        }
        if node_public_ipv4(&node).is_none() {
            continue;
        }
        let _ = run_node_rbl_check(app, &node).await;
    }
}

// ---- TLS 1.2 Handshake Certificate + X.509 DER Validity Inspector & RDAP ----

fn build_tls12_client_hello(domain: &str) -> Vec<u8> {
    let host_bytes = domain.as_bytes();
    let mut sni_ext = Vec::with_capacity(host_bytes.len() + 9);
    sni_ext.extend_from_slice(&0x0000u16.to_be_bytes()); // server_name extension
    let sni_list_len = (host_bytes.len() + 3) as u16;
    sni_ext.extend_from_slice(&(sni_list_len + 2).to_be_bytes());
    sni_ext.extend_from_slice(&sni_list_len.to_be_bytes());
    sni_ext.push(0x00); // host_name type
    sni_ext.extend_from_slice(&(host_bytes.len() as u16).to_be_bytes());
    sni_ext.extend_from_slice(host_bytes);

    // supported_groups (x25519, secp256r1, secp384r1)
    let groups_ext: [u8; 12] = [
        0x00, 0x0a, 0x00, 0x08, 0x00, 0x06, 0x00, 0x1d, 0x00, 0x17, 0x00, 0x18,
    ];
    // ec_point_formats (uncompressed)
    let ec_fmt_ext: [u8; 6] = [0x00, 0x0b, 0x00, 0x02, 0x01, 0x00];
    // signature_algorithms
    let sig_algs_ext: [u8; 16] = [
        0x00, 0x0d, 0x00, 0x0c, 0x00, 0x0a, 0x04, 0x03, 0x08, 0x04, 0x04, 0x01, 0x05, 0x03, 0x05,
        0x01,
    ];

    let mut exts = Vec::new();
    exts.extend_from_slice(&sni_ext);
    exts.extend_from_slice(&groups_ext);
    exts.extend_from_slice(&ec_fmt_ext);
    exts.extend_from_slice(&sig_algs_ext);

    let ciphers: [u8; 14] = [
        0xc0, 0x2b, // TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256
        0xc0, 0x2f, // TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256
        0xc0, 0x2c, // TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384
        0xc0, 0x30, // TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384
        0xcc, 0xa9, // TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256
        0xcc, 0xa8, // TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256
        0x00, 0x9c, // TLS_RSA_WITH_AES_128_GCM_SHA256
    ];

    let mut body = Vec::with_capacity(64 + exts.len());
    body.extend_from_slice(&[0x03, 0x03]); // TLS 1.2
    body.extend_from_slice(&rand::random::<[u8; 32]>());
    body.push(0x00); // session_id length = 0
    body.extend_from_slice(&(ciphers.len() as u16).to_be_bytes());
    body.extend_from_slice(&ciphers);
    body.extend_from_slice(&[0x01, 0x00]); // compression methods: null
    body.extend_from_slice(&(exts.len() as u16).to_be_bytes());
    body.extend_from_slice(&exts);

    let mut hs = Vec::with_capacity(4 + body.len());
    hs.push(0x01); // ClientHello
    let body_len = body.len() as u32;
    hs.extend_from_slice(&body_len.to_be_bytes()[1..4]);
    hs.extend_from_slice(&body);

    let mut record = Vec::with_capacity(5 + hs.len());
    record.push(0x16); // Handshake
    record.extend_from_slice(&[0x03, 0x01]);
    record.extend_from_slice(&(hs.len() as u16).to_be_bytes());
    record.extend_from_slice(&hs);
    record
}

fn read_der_tlv(input: &[u8]) -> Result<(u8, &[u8], &[u8])> {
    if input.len() < 2 {
        bail!("truncated DER TLV");
    }
    let tag = input[0];
    let b1 = input[1];
    let (len, hdr_len) = if (b1 & 0x80) == 0 {
        (b1 as usize, 2usize)
    } else {
        let num_octets = (b1 & 0x7f) as usize;
        if num_octets == 0 || num_octets > 4 || input.len() < 2 + num_octets {
            bail!("invalid DER length");
        }
        let mut l = 0usize;
        for &b in &input[2..2 + num_octets] {
            l = (l << 8) | (b as usize);
        }
        (l, 2 + num_octets)
    };
    if input.len() < hdr_len + len {
        bail!("DER value exceeds outer container");
    }
    Ok((tag, &input[hdr_len..hdr_len + len], &input[hdr_len + len..]))
}

fn parse_asn1_time(tag: u8, bytes: &[u8]) -> Result<i64> {
    let s = std::str::from_utf8(bytes).map_err(|_| anyhow!("non-ASCII ASN.1 time"))?;
    let trimmed = s.strip_suffix('Z').ok_or_else(|| anyhow!("ASN.1 time missing Z"))?;
    let dt = match tag {
        0x17 => {
            // UTCTime: YYMMDDHHMMSSZ
            if trimmed.len() != 12 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
                bail!("malformed UTCTime");
            }
            let yy: i32 = trimmed[0..2].parse()?;
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            let full = format!("{year:04}{}", &trimmed[2..]);
            NaiveDateTime::parse_from_str(&full, "%Y%m%d%H%M%S")?
        }
        0x18 => {
            // GeneralizedTime: YYYYMMDDHHMMSSZ
            if trimmed.len() < 14 || !trimmed[..14].bytes().all(|b| b.is_ascii_digit()) {
                bail!("malformed GeneralizedTime");
            }
            NaiveDateTime::parse_from_str(&trimmed[..14], "%Y%m%d%H%M%S")?
        }
        _ => bail!("unexpected ASN.1 time tag 0x{tag:02x}"),
    };
    Ok(Utc.from_utc_datetime(&dt).timestamp())
}

/// Extracts `notAfter` Unix timestamp from an X.509 DER-encoded certificate.
pub fn parse_x509_not_after(cert_der: &[u8]) -> Result<i64> {
    let (tag, cert_seq, _) = read_der_tlv(cert_der)?;
    if tag != 0x30 {
        bail!("X.509 certificate outer tag is not SEQUENCE");
    }
    let (tbs_tag, mut tbs, _) = read_der_tlv(cert_seq)?;
    if tbs_tag != 0x30 {
        bail!("TBSCertificate is not SEQUENCE");
    }
    // Optional explicit [0] version
    let (first_tag, _, rest_after_first) = read_der_tlv(tbs)?;
    if first_tag == 0xa0 {
        tbs = rest_after_first;
        // serialNumber
        let (_, _, r) = read_der_tlv(tbs)?;
        tbs = r;
    } else {
        // first element was serialNumber
        tbs = rest_after_first;
    }
    // signature AlgorithmIdentifier
    let (_, _, r) = read_der_tlv(tbs)?;
    tbs = r;
    // issuer Name
    let (_, _, r) = read_der_tlv(tbs)?;
    tbs = r;
    // validity Validity ::= SEQUENCE { notBefore, notAfter }
    let (val_tag, validity_seq, _) = read_der_tlv(tbs)?;
    if val_tag != 0x30 {
        bail!("X.509 Validity is not SEQUENCE");
    }
    let (_, _not_before, after_nb) = read_der_tlv(validity_seq)?;
    let (na_tag, not_after_bytes, _) = read_der_tlv(after_nb)?;
    parse_asn1_time(na_tag, not_after_bytes)
}

async fn inspect_tls12_certificates(addr: SocketAddr, domain: &str) -> Result<(i64, usize)> {
    let mut stream = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(addr))
        .await
        .map_err(|_| anyhow!("TCP connect timeout"))??;
    let hello = build_tls12_client_hello(domain);
    tokio::time::timeout(Duration::from_secs(5), stream.write_all(&hello))
        .await
        .map_err(|_| anyhow!("TLS write timeout"))??;

    let mut hs_buf = Vec::with_capacity(8192);
    for _ in 0..16 {
        let mut hdr = [0u8; 5];
        tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut hdr))
            .await
            .map_err(|_| anyhow!("TLS read timeout"))??;
        let content_type = hdr[0];
        let rec_len = u16::from_be_bytes([hdr[3], hdr[4]]) as usize;
        if rec_len > 32_768 || hs_buf.len() + rec_len > 131_072 {
            bail!("TLS record exceeds size cap");
        }
        let prev = hs_buf.len();
        hs_buf.resize(prev + rec_len, 0);
        tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut hs_buf[prev..]))
            .await
            .map_err(|_| anyhow!("TLS payload read timeout"))??;

        if content_type == 0x15 {
            bail!("TLS alert from server");
        }
        if content_type != 0x16 {
            continue;
        }
        // Scan accumulated handshake messages for Certificate (type 11 = 0x0b)
        let mut pos = 0usize;
        while pos + 4 <= hs_buf.len() {
            let msg_type = hs_buf[pos];
            let msg_len = u32::from_be_bytes([0, hs_buf[pos + 1], hs_buf[pos + 2], hs_buf[pos + 3]]) as usize;
            if pos + 4 + msg_len > hs_buf.len() {
                break;
            }
            if msg_type == 0x0b {
                let payload = &hs_buf[pos + 4..pos + 4 + msg_len];
                if payload.len() < 3 {
                    bail!("empty TLS Certificate message");
                }
                let list_len = u32::from_be_bytes([0, payload[0], payload[1], payload[2]]) as usize;
                if 3 + list_len > payload.len() {
                    bail!("truncated TLS Certificate list");
                }
                let mut cpos = 3usize;
                let mut certs: Vec<&[u8]> = Vec::new();
                while cpos + 3 <= 3 + list_len {
                    let clen =
                        u32::from_be_bytes([0, payload[cpos], payload[cpos + 1], payload[cpos + 2]]) as usize;
                    cpos += 3;
                    if cpos + clen > 3 + list_len {
                        bail!("truncated DER certificate entry");
                    }
                    certs.push(&payload[cpos..cpos + clen]);
                    cpos += clen;
                }
                let Some(leaf) = certs.first() else {
                    bail!("server presented zero certificates");
                };
                let not_after = parse_x509_not_after(leaf)?;
                return Ok((not_after, certs.len()));
            }
            pos += 4 + msg_len;
        }
    }
    bail!("TLS Certificate message not received")
}

pub fn parse_rdap_expiration_ts(json: &serde_json::Value) -> Option<i64> {
    let events = json.get("events")?.as_array()?;
    for ev in events {
        let action = ev.get("eventAction").and_then(|v| v.as_str()).unwrap_or("");
        if action.eq_ignore_ascii_case("expiration") {
            if let Some(date_str) = ev.get("eventDate").and_then(|v| v.as_str()) {
                if let Ok(dt) = DateTime::parse_from_rfc3339(date_str.trim()) {
                    return Some(dt.timestamp());
                }
            }
        }
    }
    None
}

async fn fetch_rdap_days(http: &reqwest::Client, domain: &str, now: i64) -> Option<i64> {
    let labels: Vec<&str> = domain.split('.').collect();
    let mut candidates = vec![domain.to_owned()];
    if labels.len() > 2 {
        let root2 = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
        candidates.push(root2);
        if labels.len() > 3 && labels[labels.len() - 2].len() <= 3 {
            let root3 = format!(
                "{}.{}.{}",
                labels[labels.len() - 3],
                labels[labels.len() - 2],
                labels[labels.len() - 1]
            );
            candidates.insert(1, root3);
        }
    }
    for cand in candidates {
        let url = format!("https://rdap.org/domain/{cand}");
        let Ok(resp) = tokio::time::timeout(Duration::from_secs(7), http.get(&url).send()).await else {
            continue;
        };
        let Ok(resp) = resp else { continue };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(body) = resp.json::<serde_json::Value>().await else { continue };
        if let Some(exp_ts) = parse_rdap_expiration_ts(&body) {
            return Some((exp_ts - now).div_euclid(86_400));
        }
    }
    None
}

pub fn validate_watch_domain(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.len() > 253 || !trimmed.contains('.') {
        bail!("请输入合法的公网域名（例如 example.com）");
    }
    if trimmed.parse::<IpAddr>().is_ok() {
        bail!("域名监控仅支持域名，不支持直接填写 IP");
    }
    if trimmed == "localhost"
        || trimmed.ends_with(".localhost")
        || trimmed.ends_with(".local")
        || trimmed.ends_with(".internal")
        || trimmed.ends_with(".arpa")
    {
        bail!("不支持内网或保留后缀域名");
    }
    for label in trimmed.split('.') {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            bail!("域名格式不合法");
        }
    }
    Ok(trimmed)
}

pub async fn execute_domain_check(app: &App, w: &DomainWatchRow) -> DomainWatchCheckResult {
    let now = Utc::now().timestamp();
    let mut errors: Vec<String> = Vec::new();

    // 1. Raw UDP DNS A + AAAA resolution & anti-hijack assertion
    let mut resolved: Vec<IpAddr> = Vec::new();
    if let Ok(v4s) = udp_dns_query(&w.domain, DNS_TYPE_A).await {
        resolved.extend(v4s);
    }
    if let Ok(v6s) = udp_dns_query(&w.domain, DNS_TYPE_AAAA).await {
        resolved.extend(v6s);
    }
    let mut resolved_strs: Vec<String> = resolved.iter().map(IpAddr::to_string).collect();
    resolved_strs.sort();
    resolved_strs.dedup();
    let resolved_ips = resolved_strs.join(",");

    let expected_set: HashSet<String> = w
        .expect_dns
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<IpAddr>().ok().map(|ip| ip.to_string()))
        .collect();

    let dns_ok = if resolved.is_empty() {
        errors.push("DNS 未解析到任何记录".into());
        false
    } else if !expected_set.is_empty() {
        let all_match = resolved_strs.iter().all(|ip| expected_set.contains(ip));
        if !all_match {
            errors.push(format!("DNS 解析结果 ({resolved_ips}) 与预期白名单不符"));
        }
        all_match
    } else {
        true
    };

    // 2. RDAP domain expiration check
    let domain_days = fetch_rdap_days(&app.http, &w.domain, now).await;

    // 3. TLS certificate expiry + chain completeness (SSRF-guarded to public IPs only)
    let mut cert_days = None;
    let mut chain_ok = true;
    let public_ip = resolved.iter().copied().find(|&ip| is_public_ip(ip));
    if resolved.iter().any(|&ip| !is_public_ip(ip)) {
        chain_ok = false;
        errors.push("DNS 解析包含非公网地址，已拦截连接".into());
    } else if let Some(target_ip) = public_ip {
        if let Ok((not_after, cert_count)) =
            inspect_tls12_certificates(SocketAddr::new(target_ip, w.port), &w.domain).await
        {
            cert_days = Some((not_after - now).div_euclid(86_400));
            if cert_count < 2 {
                chain_ok = false;
                errors.push("TLS 服务端未下发完整中间证书链".into());
            }
        }
        let url = if w.port == 443 {
            format!("https://{}/", w.domain)
        } else {
            format!("https://{}:{}/", w.domain, w.port)
        };
        match tokio::time::timeout(Duration::from_secs(6), app.http.head(&url).send()).await {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => {
                chain_ok = false;
                errors.push(format!("HTTPS 证书链校验失败: {e}"));
            }
            Err(_) => {
                if cert_days.is_none() {
                    chain_ok = false;
                    errors.push("TLS 握手超时".into());
                }
            }
        }
    } else {
        chain_ok = false;
    }

    DomainWatchCheckResult {
        domain_days,
        cert_days,
        chain_ok,
        dns_ok,
        resolved_ips,
        last_error: errors.join("；"),
        checked_at: now,
    }
}

pub async fn check_and_record_watch(app: &Shared, w: &DomainWatchRow) -> Result<DomainWatchRow> {
    let res = execute_domain_check(app, w).await;
    app.db.save_domain_watch_result(w.id, &res)?;

    let notify_enabled = w.alert_days > 0 && app.db.get("notify_domain").as_deref() != Some("off");
    if notify_enabled {
        let warn_days = w.alert_days.clamp(1, 365);
        let mut issues = Vec::new();
        if !res.dns_ok {
            issues.push(format!("DNS 异常/疑似劫持（当前解析：{}）", res.resolved_ips));
        }
        if !res.chain_ok {
            issues.push("TLS 证书链校验失败或缺少中间证书".to_owned());
        }
        if let Some(cd) = res.cert_days.filter(|&d| d <= warn_days) {
            issues.push(format!("TLS 证书仅剩 {cd} 天到期"));
        }
        if let Some(dd) = res.domain_days.filter(|&d| d <= warn_days) {
            issues.push(format!("域名注册仅剩 {dd} 天到期"));
        }
        let prev_bad = w.dns_ok == Some(false)
            || w.chain_ok == Some(false)
            || w.cert_days.is_some_and(|d| d <= warn_days)
            || w.domain_days.is_some_and(|d| d <= warn_days);
        if !issues.is_empty() && !prev_bad {
            crate::notify::emit(
                app,
                "domain",
                &w.domain,
                "",
                format!("🚨 域名监控告警：{}", w.name),
                format!("{} ({}:{})：{}", w.name, w.domain, w.port, issues.join("；")),
            );
        } else if issues.is_empty() && prev_bad && w.last_check_at > 0 {
            crate::notify::emit(
                app,
                "domain_ok",
                &w.domain,
                "",
                format!("🟢 域名监控恢复：{}", w.name),
                format!("{} ({}:{}) 所有 DNS 与证书链指标已恢复正常", w.name, w.domain, w.port),
            );
        }
    }

    app.db
        .domain_watch(w.id)?
        .ok_or_else(|| anyhow!("domain_watch {} disappeared", w.id))
}

pub async fn sweep_domain_watches(app: &Shared) {
    let Ok(watches) = app.db.domain_watches() else { return };
    let now = Utc::now().timestamp();
    for w in watches {
        let interval = w.interval_secs.clamp(60, 86_400);
        if w.last_check_at > 0 && now.saturating_sub(w.last_check_at) < interval {
            continue;
        }
        let _ = check_and_record_watch(app, &w).await;
    }
}

// ---- HTTP Handlers ----

fn default_https_port() -> u16 {
    443
}
fn default_watch_interval() -> i64 {
    3600
}
fn default_alert_days() -> i64 {
    14
}

#[derive(Deserialize)]
pub struct DomainWatchBody {
    pub name: String,
    pub domain: String,
    #[serde(default = "default_https_port")]
    pub port: u16,
    #[serde(default)]
    pub expect_dns: String,
    #[serde(default = "default_watch_interval", alias = "check_interval")]
    pub interval_secs: i64,
    #[serde(default = "default_alert_days")]
    pub alert_days: i64,
}

fn validate_domain_watch_body(b: DomainWatchBody) -> Result<DomainWatchInput, Response> {
    let name = b.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(answer(StatusCode::BAD_REQUEST, "监控名称不能为空且不超过 64 个字符"));
    }
    let domain = match validate_watch_domain(&b.domain) {
        Ok(d) => d,
        Err(e) => return Err(answer(StatusCode::BAD_REQUEST, e.to_string())),
    };
    if b.port == 0 {
        return Err(answer(StatusCode::BAD_REQUEST, "端口必须在 1-65535 之间"));
    }
    if !(60..=86_400).contains(&b.interval_secs) {
        return Err(answer(StatusCode::BAD_REQUEST, "检测间隔需在 60-86400 秒之间"));
    }
    if !(0..=365).contains(&b.alert_days) {
        return Err(answer(StatusCode::BAD_REQUEST, "提前告警天数需在 0-365 天之间"));
    }
    let mut expect_ips = Vec::new();
    for item in b.expect_dns.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        match item.parse::<IpAddr>() {
            Ok(ip) if is_public_ip(ip) => expect_ips.push(ip.to_string()),
            Ok(_) => return Err(answer(StatusCode::BAD_REQUEST, "预期 DNS 白名单仅支持公网 IP")),
            Err(_) => return Err(answer(StatusCode::BAD_REQUEST, "预期 DNS 格式不合法，请填写逗号分隔的 IP")),
        }
    }
    Ok(DomainWatchInput {
        name,
        domain,
        port: b.port,
        expect_dns: expect_ips.join(","),
        interval_secs: b.interval_secs,
        alert_days: b.alert_days,
    })
}

pub async fn list_domain_watches(_user: ViewerUser, State(app): State<Shared>) -> Response {
    match app.db.domain_watches() {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => err(e),
    }
}

pub async fn create_domain_watch(
    _: Admin,
    State(app): State<Shared>,
    body: BodyResult<DomainWatchBody>,
) -> Response {
    let Json(b) = match body {
        Ok(v) => v,
        Err(e) => return answer(StatusCode::BAD_REQUEST, e.body_text()),
    };
    let input = match validate_domain_watch_body(b) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let id = match app.db.create_domain_watch(&input) {
        Ok(id) => id,
        Err(e) => return err(e),
    };
    let row = app.db.domain_watch(id).ok().flatten();
    let hub = app.clone();
    tokio::spawn(async move {
        if let Ok(Some(w)) = hub.db.domain_watch(id) {
            let _ = check_and_record_watch(&hub, &w).await;
        }
    });
    match row {
        Some(r) => Json(r).into_response(),
        None => Json(serde_json::json!({ "id": id, "ok": true })).into_response(),
    }
}

pub async fn update_domain_watch(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: BodyResult<DomainWatchBody>,
) -> Response {
    let Json(b) = match body {
        Ok(v) => v,
        Err(e) => return answer(StatusCode::BAD_REQUEST, e.body_text()),
    };
    let input = match validate_domain_watch_body(b) {
        Ok(v) => v,
        Err(r) => return r,
    };
    match app.db.update_domain_watch(id, &input) {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => err(e),
    }
}

pub async fn delete_domain_watch(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    match app.db.delete_domain_watch(id) {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => err(e),
    }
}

pub async fn check_domain_watch_now(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    let w = match app.db.domain_watch(id) {
        Ok(Some(w)) => w,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => return err(e),
    };
    match check_and_record_watch(&app, &w).await {
        Ok(updated) => Json(updated).into_response(),
        Err(e) => err(e),
    }
}

pub async fn check_node_rbl_now(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    let node = match app.db.node(id) {
        Ok(Some(n)) => n,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => return err(e),
    };
    match run_node_rbl_check(&app, &node).await {
        Ok((ip, hits, checked_at)) => Json(serde_json::json!({
            "ok": true,
            "ip": ip.map(|v| v.to_string()),
            "rbl_hits": hits,
            "checked_at": checked_at,
        }))
        .into_response(),
        Err(e) => err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_state_diagnosis_distinguishes_port_block_ip_block_and_true_down() {
        let now = 1_700_000_000;
        assert_eq!(diagnose_node(true, now - 5, 0, 0, now, None), "");

        let port_blocked = ProbeDiagSummary {
            icmp_ok: 1,
            tcp_http_total: 2,
            tcp_http_dead: 2,
            total: 3,
            dead: 2,
        };
        assert_eq!(diagnose_node(true, now - 5, 0, 0, now, Some(port_blocked)), "port_blocked");

        let ip_blocked = ProbeDiagSummary {
            icmp_ok: 0,
            tcp_http_total: 2,
            tcp_http_dead: 2,
            total: 3,
            dead: 3,
        };
        assert_eq!(diagnose_node(true, now - 5, 0, 0, now, Some(ip_blocked)), "ip_blocked");

        // Offline within grace window (down_since == 0) stays empty to avoid false flicker.
        assert_eq!(diagnose_node(false, now - 30, 0, 0, now, None), "");
        // Confirmed down past grace window -> true_down.
        assert_eq!(diagnose_node(false, now - 300, now - 300, 0, now, None), "true_down");
        // Muted node suppresses diagnosis badge.
        assert_eq!(diagnose_node(false, now - 300, now - 300, now + 600, now, None), "");
    }

    #[test]
    fn rfc1035_dns_packet_builder_and_compressed_response_parser_work() {
        let q = build_dns_query(0x42a1, "Example.COM.", DNS_TYPE_A).unwrap();
        assert_eq!(&q[0..2], &[0x42, 0xa1]);
        assert_eq!(&q[12..], b"\x07example\x03com\x00\x00\x01\x00\x01");

        // Build synthetic DNS response with 0xc00c compression pointer + A record 93.184.216.34
        let mut resp = Vec::new();
        resp.extend_from_slice(&[0x42, 0xa1, 0x81, 0x80]); // QR=1, RD=1, RA=1, NOERROR
        resp.extend_from_slice(&[0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
        resp.extend_from_slice(b"\x07example\x03com\x00\x00\x01\x00\x01");
        resp.extend_from_slice(&[0xc0, 0x0c]); // pointer to offset 12
        resp.extend_from_slice(&[0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04]);
        resp.extend_from_slice(&[93, 184, 216, 34]);

        let ips = parse_dns_response(&resp, 0x42a1, DNS_TYPE_A).unwrap();
        assert_eq!(ips, vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))]);

        // NXDOMAIN (rcode = 3) returns empty Vec cleanly.
        let mut nx = resp.clone();
        nx[3] = 0x83;
        assert!(parse_dns_response(&nx, 0x42a1, DNS_TYPE_A).unwrap().is_empty());
    }

    #[test]
    fn rdap_and_x509_der_validity_parsers_extract_exact_timestamps() {
        let rdap = serde_json::json!({
            "events": [
                { "eventAction": "registration", "eventDate": "2020-01-01T00:00:00Z" },
                { "eventAction": "expiration", "eventDate": "2027-06-15T12:00:00Z" }
            ]
        });
        let exp = parse_rdap_expiration_ts(&rdap).unwrap();
        assert_eq!(exp, 1_813_060_800);

        // Minimal synthetic X.509 v3 DER certificate structure up to Validity.notAfter
        let validity = b"\x30\x1e\x17\x0d260101000000Z\x17\x0d271231235959Z";
        let mut tbs = Vec::new();
        tbs.extend_from_slice(b"\xa0\x03\x02\x01\x02"); // [0] v3
        tbs.extend_from_slice(b"\x02\x01\x01"); // serial
        tbs.extend_from_slice(b"\x30\x00"); // sigAlg
        tbs.extend_from_slice(b"\x30\x00"); // issuer
        tbs.extend_from_slice(validity);
        let mut tbs_tlv = vec![0x30, tbs.len() as u8];
        tbs_tlv.extend_from_slice(&tbs);
        let mut cert_tlv = vec![0x30, tbs_tlv.len() as u8];
        cert_tlv.extend_from_slice(&tbs_tlv);

        let not_after = parse_x509_not_after(&cert_tlv).unwrap();
        assert_eq!(not_after, Utc.with_ymd_and_hms(2027, 12, 31, 23, 59, 59).unwrap().timestamp());
    }
}
