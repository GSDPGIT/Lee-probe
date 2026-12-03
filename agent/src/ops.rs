//! v4.0 Zero-Trust Ed25519 Signed Remote Operations (`ops_exec` / `ops_result`).
//!
//! Security model:
//! - The Hub NEVER holds the admin's Ed25519 private key.
//! - Each Agent verifies every incoming `OpsExecParams` directly against its
//!   locally pinned 32-byte `MONITOR_ADMIN_PUBKEY` (`--admin-pubkey`), enforcing
//!   that the request is bound to this node and deployment. A local journal
//!   records an operation before executing it and answers retries by request ID.
//! - The agent can inspect processes or restart a resource on its local allowlist.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use tokio::process::Command;

const JOURNAL_LIMIT: usize = 4096;
const JOURNAL_RETENTION_SECS: i64 = 86_400;
const MAX_CLOCK_SKEW_SECS: i64 = 30;
const MAX_TTL_SECS: i64 = 300;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct OpsExecParams {
    pub payload_b64: String,
    pub sig_b64: String,
    #[serde(default)]
    pub pubkey_b64: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct OpsPayload {
    pub v: u8,
    pub req_id: String,
    pub node: String,
    pub deployment: String,
    pub action: String,
    #[serde(default)]
    pub target: String,
    pub exp: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct OpsProcess {
    pub pid: u32,
    pub name: String,
    pub cpu: f64,
    pub mem: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct OpsPort {
    pub proto: String,
    pub local: String,
    pub pid: u32,
    pub name: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct OpsData {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub processes: Vec<OpsProcess>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<OpsPort>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct OpsResult {
    pub req_id: String,
    pub ok: bool,
    pub error: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<OpsData>,
}

impl OpsResult {
    pub fn err(req_id: impl Into<String>, msg: impl Into<String>) -> Self {
        Self {
            req_id: req_id.into(),
            ok: false,
            error: msg.into(),
            status: "rejected".into(),
            data: None,
        }
    }

    pub fn ok(req_id: impl Into<String>, data: OpsData) -> Self {
        Self {
            req_id: req_id.into(),
            ok: true,
            error: String::new(),
            status: "finished".into(),
            data: Some(data),
        }
    }
}

/// Parses a 32-byte Ed25519 public key from 64-char hex or base64/base64url.
pub fn parse_admin_pubkey(raw: &str) -> Result<[u8; 32], String> {
    let clean = raw.trim();
    if clean.is_empty() {
        return Err("admin pubkey is empty".into());
    }
    if clean.len() == 64 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut out = [0u8; 32];
        for (i, slot) in out.iter_mut().enumerate() {
            let byte_str = &clean[i * 2..i * 2 + 2];
            *slot = u8::from_str_radix(byte_str, 16).map_err(|_| "invalid hex in admin pubkey")?;
        }
        return Ok(out);
    }
    let decoded = decode_b64_flexible(clean).ok_or_else(|| {
        "invalid --admin-pubkey: expected 64-char hex or 43-char Base64URL Ed25519 public key".to_owned()
    })?;
    <[u8; 32]>::try_from(decoded.as_slice())
        .map_err(|_| format!("invalid Ed25519 public key length: got {} bytes, expected 32", decoded.len()))
}

fn decode_b64_flexible(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url_norm: String = trimmed
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '+' => '-',
            '/' => '_',
            other => other,
        })
        .collect();
    URL_SAFE_NO_PAD
        .decode(url_norm.as_bytes())
        .or_else(|_| B64_STD.decode(trimmed.as_bytes()))
        .ok()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OpsIdentity {
    pub node: String,
    pub deployment: String,
}

fn audience(label: &[u8], value: &str) -> String {
    let mut context = ring::digest::Context::new(&ring::digest::SHA256);
    context.update(b"lee-probe/ops/v2/");
    context.update(label);
    context.update(b"\0");
    context.update(value.as_bytes());
    URL_SAFE_NO_PAD.encode(context.finish().as_ref())
}

impl OpsIdentity {
    pub fn new(token: &str, connection_url: &str, installation: &str) -> Self {
        Self {
            node: audience(b"node", &format!("{installation}:{token}")),
            deployment: audience(b"deployment", connection_url),
        }
    }
}

pub fn installation_id(dir: &Path, create: bool) -> anyhow::Result<String> {
    anyhow::ensure!(dir.is_absolute() && dir.is_dir(), "operations state directory must exist and be absolute");
    let id_path = dir.join("ops-node-id");
    let id = match fs::read_to_string(&id_path) {
        Ok(id) => id,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound && create => {
            let mut random = [0u8; 32];
            SystemRandom::new().fill(&mut random).map_err(|_| anyhow::anyhow!("cannot generate node ID"))?;
            let id = URL_SAFE_NO_PAD.encode(random);
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&id_path) {
                Ok(mut file) => {
                    file.write_all(id.as_bytes())?;
                    file.sync_all()?;
                    #[cfg(unix)]
                    fs::File::open(dir)?.sync_all()?;
                    id
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => fs::read_to_string(&id_path)?,
                Err(err) => return Err(err.into()),
            }
        }
        Err(err) => return Err(err.into()),
    };
    let id = id.trim();
    anyhow::ensure!(valid_audience(id), "operations installation ID is invalid");
    Ok(id.to_owned())
}

fn valid_audience(value: &str) -> bool {
    value.len() == 43 && URL_SAFE_NO_PAD.decode(value).is_ok_and(|bytes| bytes.len() == 32)
}

#[derive(Deserialize, Serialize)]
struct JournalEntry {
    payload: OpsPayload,
    result: Option<OpsResult>,
}

pub struct OpsVerifier {
    pinned_pubkey: Option<[u8; 32]>,
    identity: OpsIdentity,
    state_dir: Option<PathBuf>,
    restart_allowlist: Vec<String>,
}

impl OpsVerifier {
    pub fn new(
        pinned_pubkey: Option<[u8; 32]>,
        identity: OpsIdentity,
        state_dir: Option<PathBuf>,
        restart_allowlist: Vec<String>,
    ) -> Self {
        Self { pinned_pubkey, identity, state_dir, restart_allowlist }
    }

    pub fn mark_connected(&self) {
        if let Some(dir) = self.state_dir.as_ref().filter(|dir| dir.is_absolute()) {
            let _ = fs::write(dir.join("ready.pid"), format!("{}\n", std::process::id()));
        }
    }

    pub fn available(&self) -> bool {
        self.pinned_pubkey.is_some() && valid_audience(&self.identity.node)
            && self.state_dir.as_ref().is_some_and(|p| p.is_absolute() && p.is_dir())
    }

    #[allow(clippy::result_large_err)]
    pub fn verify(&self, params: &OpsExecParams, now_unix: i64) -> Result<OpsPayload, OpsResult> {
        if params.payload_b64.len() > 4096 {
            return Err(OpsResult::err("", "Signed operation is too large"));
        }
        let payload_bytes = decode_b64_flexible(&params.payload_b64)
            .ok_or_else(|| OpsResult::err("", "无法解码签名载荷 payload_b64"))?;

        let untrusted_req_id = serde_json::from_slice::<serde_json::Value>(&payload_bytes)
            .ok()
            .and_then(|v| v.get("req_id").and_then(|r| r.as_str()).map(str::to_owned))
            .unwrap_or_default();

        if !valid_audience(&self.identity.node) || !valid_audience(&self.identity.deployment) {
            return Err(OpsResult::err(untrusted_req_id, "Agent signing identity is unavailable"));
        }
        let Some(pubkey) = self.pinned_pubkey else {
            return Err(OpsResult::err(
                untrusted_req_id,
                "该节点未配置管理员公钥 (--admin-pubkey / MONITOR_ADMIN_PUBKEY)，零信任运维默认关闭",
            ));
        };

        if !params.pubkey_b64.trim().is_empty() {
            if let Ok(caller_pub) = parse_admin_pubkey(&params.pubkey_b64) {
                if caller_pub != pubkey {
                    return Err(OpsResult::err(
                        untrusted_req_id,
                        "浏览器签名公钥与该节点锁定的 MONITOR_ADMIN_PUBKEY 不匹配",
                    ));
                }
            }
        }

        let sig_bytes = decode_b64_flexible(&params.sig_b64)
            .filter(|b| b.len() == 64)
            .ok_or_else(|| OpsResult::err(untrusted_req_id.clone(), "Ed25519 签名格式无效（需为 64 字节）"))?;

        UnparsedPublicKey::new(&ED25519, &pubkey)
            .verify(&payload_bytes, &sig_bytes)
            .map_err(|_| OpsResult::err(untrusted_req_id.clone(), "Ed25519 签名验证失败，指令已被拒绝"))?;

        let payload: OpsPayload = serde_json::from_slice(&payload_bytes)
            .map_err(|_| OpsResult::err(untrusted_req_id, "指令载荷 JSON 结构无效"))?;

        if payload.v != 2 {
            return Err(OpsResult::err(&payload.req_id, "不支持的指令协议版本"));
        }
        if payload.req_id.is_empty() || payload.req_id.len() > 64
            || !payload.req_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') {
            return Err(OpsResult::err(&payload.req_id, "无效的请求 req_id"));
        }
        if payload.node != self.identity.node || payload.deployment != self.identity.deployment {
            return Err(OpsResult::err(&payload.req_id, "Signed operation is for a different node or deployment"));
        }
        if payload.exp > now_unix.saturating_add(MAX_TTL_SECS) {
            return Err(OpsResult::err(&payload.req_id, "指令有效期超出安全上限 (300s)"));
        }
        Ok(payload)
    }
}

fn read_journal(path: &Path) -> std::io::Result<BTreeMap<String, JournalEntry>> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(err) => return Err(err),
    };
    serde_json::from_reader(file).map_err(std::io::Error::other)
}

pub(crate) fn write_state(path: &Path, state: &impl Serialize) -> std::io::Result<()> {
    let tmp = path.with_extension("new");
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    // Recover a temporary file left by a crash. This service owns the state directory.
    match fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    let mut file = options.open(&tmp)?;
    let result = (|| {
        serde_json::to_writer(&mut file, state).map_err(std::io::Error::other)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        #[cfg(unix)]
        fs::File::open(path.parent().ok_or(std::io::Error::other("invalid state directory"))?)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

fn unknown(req_id: &str, reason: &str) -> OpsResult {
    let mut response = OpsResult::err(req_id, reason);
    response.status = "unknown".into();
    response
}

fn unix_now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0))
}

pub fn generate_signing_key(path: &Path) -> anyhow::Result<()> {
    let key = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
        .map_err(|_| anyhow::anyhow!("could not generate Ed25519 key"))?;
    let pair = Ed25519KeyPair::from_pkcs8(key.as_ref())
        .map_err(|_| anyhow::anyhow!("could not read generated key"))?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    writeln!(file, "-----BEGIN PRIVATE KEY-----")?;
    writeln!(file, "{}", B64_STD.encode(key.as_ref()))?;
    writeln!(file, "-----END PRIVATE KEY-----")?;
    file.sync_all()?;
    println!("{}", URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()));
    Ok(())
}

pub fn sign_operation(key: &Path, identity_path: &Path, action: &str, target: &str) -> anyhow::Result<()> {
    let identity: OpsIdentity = serde_json::from_reader(fs::File::open(identity_path)?)?;
    anyhow::ensure!(valid_audience(&identity.node) && valid_audience(&identity.deployment),
        "invalid node or deployment audience in the trusted identity file");
    anyhow::ensure!(
        (action == "inspect_top" && target.is_empty()) ||
            (action == "restart_unit" && target.split_once(':').is_some_and(|(kind, name)| {
                matches!(kind, "docker" | "systemd" | "win_svc") && valid_unit_token(name) && !name.starts_with('-')
            })),
        "unsupported operation or target"
    );
    let text = fs::read_to_string(key)?;
    let encoded: String = text.lines().filter(|line| !line.starts_with("-----")).map(str::trim).collect();
    let pkcs8 = B64_STD.decode(encoded)?;
    let pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&pkcs8)
        .map_err(|_| anyhow::anyhow!("could not load PKCS#8 Ed25519 PEM key"))?;
    let mut req_id = [0u8; 16];
    SystemRandom::new().fill(&mut req_id).map_err(|_| anyhow::anyhow!("could not generate request ID"))?;
    let payload = serde_json::to_vec(&OpsPayload {
        v: 2,
        req_id: URL_SAFE_NO_PAD.encode(req_id),
        node: identity.node,
        deployment: identity.deployment,
        action: action.to_owned(),
        target: target.to_owned(),
        exp: unix_now().saturating_add(120),
    })?;
    let signed = OpsExecParams {
        sig_b64: URL_SAFE_NO_PAD.encode(pair.sign(&payload).as_ref()),
        payload_b64: URL_SAFE_NO_PAD.encode(payload),
        pubkey_b64: URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()),
    };
    println!("{}", serde_json::to_string(&signed)?);
    Ok(())
}

pub fn busy_result(params: &OpsExecParams) -> OpsResult {
    if params.payload_b64.len() > 4096 {
        return unknown("", "Another operation is running");
    }
    let req_id = decode_b64_flexible(&params.payload_b64)
        .and_then(|data| serde_json::from_slice::<OpsPayload>(&data).ok())
        .map(|payload| payload.req_id)
        .unwrap_or_default();
    unknown(&req_id, "Another operation is running. Retry the same signed request")
}

struct JournalLockGuard(fs::File);

impl Drop for JournalLockGuard {
    fn drop(&mut self) {
        // Explicit unlock releases Unix flock(2) on the open file description
        // immediately even if another thread concurrently forked a child before exec.
        let _ = self.0.unlock();
    }
}

pub async fn handle_ops_exec(verifier: &OpsVerifier, params: OpsExecParams) -> OpsResult {
    let now_unix = unix_now();

    let payload = match verifier.verify(&params, now_unix) {
        Ok(p) => p,
        Err(res) => return res,
    };

    let Some(dir) = verifier.state_dir.as_ref().filter(|p| p.is_absolute() && p.is_dir()) else {
        return OpsResult::err(&payload.req_id, "Agent operation state directory is unavailable");
    };
    let mut lock_options = OpenOptions::new();
    lock_options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        lock_options.mode(0o600);
    }
    let lock = match lock_options.open(dir.join("ops-journal.lock")) {
        Ok(lock) => lock,
        Err(err) => return OpsResult::err(&payload.req_id, format!("cannot open operation lock: {err}")),
    };
    if lock.try_lock().is_err() {
        return unknown(&payload.req_id, "Another operation is updating the journal. Retry the same request");
    }
    let _lock_guard = JournalLockGuard(lock);
    let journal_path = dir.join("ops-journal.json");
    let mut journal = match read_journal(&journal_path) {
        Ok(journal) => journal,
        Err(err) => return OpsResult::err(&payload.req_id, format!("cannot read operations journal: {err}")),
    };
    journal.retain(|_, entry| entry.payload.exp.saturating_add(JOURNAL_RETENTION_SECS) >= now_unix);
    if let Some(entry) = journal.get(&payload.req_id) {
        if entry.payload != payload {
            return OpsResult::err(&payload.req_id, "Request ID already belongs to a different operation");
        }
        return entry.result.clone().unwrap_or_else(|| unknown(&payload.req_id, "Operation was recorded, outcome is unknown"));
    }
    if payload.exp < now_unix.saturating_sub(MAX_CLOCK_SKEW_SECS) {
        return OpsResult::err(&payload.req_id, "Signed operation expired");
    }
    if journal.len() >= JOURNAL_LIMIT {
        return OpsResult::err(&payload.req_id, "Operations journal is full");
    }
    let req_id = payload.req_id.clone();
    journal.insert(req_id.clone(), JournalEntry { payload: payload.clone(), result: None });
    if let Err(err) = write_state(&journal_path, &journal) {
        return OpsResult::err(req_id, format!("cannot persist operation: {err}"));
    }

    let mut result = execute_ops(payload, &verifier.restart_allowlist).await;
    if result.status == "rejected" {
        result.status = "finished".into();
    }
    if let Some(entry) = journal.get_mut(&req_id) {
        entry.result = Some(result.clone());
    }
    if write_state(&journal_path, &journal).is_err() {
        return unknown(&req_id, "Operation result could not be saved. Check the node state before retrying");
    }
    result
}

async fn execute_ops(payload: OpsPayload, restart_allowlist: &[String]) -> OpsResult {
    match payload.action.as_str() {
        "inspect_top" => {
            let (processes, ports) = inspect_top_and_ports().await;
            OpsResult::ok(
                payload.req_id,
                OpsData {
                    processes,
                    ports,
                    message: String::new(),
                },
            )
        }
        "restart_unit" => match restart_whitelisted_unit(&payload.target, restart_allowlist).await {
            Ok(msg) => OpsResult::ok(
                payload.req_id,
                OpsData {
                    message: msg,
                    ..OpsData::default()
                },
            ),
            Err(RestartFailure::Failed(err)) => OpsResult::err(payload.req_id, err),
            Err(RestartFailure::Unknown(err)) => unknown(&payload.req_id, &err),
        },
        "upgrade_agent" => OpsResult::err(
            payload.req_id,
            "No independent privileged updater is configured. Install a locally verified release artifact on the node",
        ),
        other => OpsResult::err(payload.req_id, format!("未知的受控动作: {other}")),
    }
}

// ---- Action 1: Read-Only Top 15 Processes & Listening Ports ----

async fn inspect_top_and_ports() -> (Vec<OpsProcess>, Vec<OpsPort>) {
    #[cfg(target_os = "linux")]
    {
        (linux_top_processes(), linux_listening_sockets())
    }
    #[cfg(windows)]
    {
        (windows_top_processes(), windows_listening_sockets().await)
    }
    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
    {
        (bsd_top_processes().await, bsd_listening_sockets().await)
    }
}

#[cfg(target_os = "linux")]
fn linux_top_processes() -> Vec<OpsProcess> {
    let page_size = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) })
        .ok()
        .filter(|&v| v > 0)
        .unwrap_or(4096);
    let clk_tck = f64::from(
        u32::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) })
            .ok()
            .filter(|&v| v > 0)
            .unwrap_or(100),
    );
    let uptime_sec = std::fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|s| s.split_ascii_whitespace().next()?.parse::<f64>().ok())
        .unwrap_or(1.0)
        .max(1.0);

    let mut list = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else { return list };
    for entry in entries.flatten() {
        let Ok(pid_str) = entry.file_name().into_string() else { continue };
        let Ok(pid) = pid_str.parse::<u32>() else { continue };
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else { continue };
        let (Some(lparen), Some(rparen)) = (stat.find('('), stat.rfind(')')) else { continue };
        if rparen <= lparen {
            continue;
        }
        let name = stat[lparen + 1..rparen].to_owned();
        let fields: Vec<&str> = stat[rparen + 1..].split_ascii_whitespace().collect();
        if fields.len() < 22 {
            continue;
        }
        let utime = fields[11].parse::<u64>().unwrap_or(0);
        let stime = fields[12].parse::<u64>().unwrap_or(0);
        let starttime = fields[19].parse::<u64>().unwrap_or(0);
        let rss_pages = fields[21].parse::<u64>().unwrap_or(0);

        let proc_secs = (uptime_sec - (starttime as f64 / clk_tck)).max(1.0);
        let cpu_pct = (((utime.saturating_add(stime)) as f64 / clk_tck) / proc_secs * 100.0).clamp(0.0, 999.0);
        let mem = rss_pages.saturating_mul(page_size);

        list.push(OpsProcess {
            pid,
            name,
            cpu: (cpu_pct * 10.0).round() / 10.0,
            mem,
        });
    }

    list.sort_by(|a, b| {
        b.mem
            .cmp(&a.mem)
            .then_with(|| b.cpu.partial_cmp(&a.cpu).unwrap_or(std::cmp::Ordering::Equal))
    });
    list.truncate(15);
    list
}

#[cfg(target_os = "linux")]
fn linux_listening_sockets() -> Vec<OpsPort> {
    let mut out = Vec::new();
    for (proto, path, is_v6) in [
        ("tcp", "/proc/net/tcp", false),
        ("tcp6", "/proc/net/tcp6", true),
    ] {
        let Ok(text) = std::fs::read_to_string(path) else { continue };
        for line in text.lines().skip(1) {
            if out.len() >= 24 {
                break;
            }
            let cols: Vec<&str> = line.split_ascii_whitespace().collect();
            if cols.len() < 4 || cols[3] != "0A" {
                continue;
            }
            if let Some(local) = format_proc_hex_addr(cols[1], is_v6) {
                out.push(OpsPort {
                    proto: proto.into(),
                    local,
                    pid: 0,
                    name: String::new(),
                });
            }
        }
    }
    out
}

#[cfg(target_os = "linux")]
fn format_proc_hex_addr(raw: &str, is_v6: bool) -> Option<String> {
    let (hex_ip, hex_port) = raw.split_once(':')?;
    let port = u16::from_str_radix(hex_port, 16).ok()?;
    if !is_v6 && hex_ip.len() == 8 {
        let n = u32::from_str_radix(hex_ip, 16).ok()?;
        let ip = std::net::Ipv4Addr::from(n.swap_bytes());
        Some(format!("{ip}:{port}"))
    } else {
        Some(format!("[::]:{port}"))
    }
}

#[cfg(windows)]
fn windows_top_processes() -> Vec<OpsProcess> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let mut list = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return list;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &raw mut entry) != 0 {
            loop {
                let pid = entry.th32ProcessID;
                if pid > 0 {
                    let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                    let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                    let mut mem = 0u64;
                    let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                    if !h.is_null() {
                        let mut pmc: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
                        pmc.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                        if GetProcessMemoryInfo(h, &raw mut pmc, pmc.cb) != 0 {
                            mem = pmc.WorkingSetSize as u64;
                        }
                        let _ = CloseHandle(h);
                    }
                    list.push(OpsProcess { pid, name, cpu: 0.0, mem });
                }
                if Process32NextW(snap, &raw mut entry) == 0 {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    list.sort_by_key(|a| std::cmp::Reverse(a.mem));
    list.truncate(15);
    list
}

#[cfg(windows)]
async fn windows_listening_sockets() -> Vec<OpsPort> {
    let mut cmd = Command::new("netstat");
    cmd.creation_flags(0x0800_0000)
        .args(["-ano", "-p", "TCP"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(3), cmd.output()).await else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut ports = Vec::new();
    for line in text.lines() {
        if ports.len() >= 24 {
            break;
        }
        let cols: Vec<&str> = line.split_ascii_whitespace().collect();
        if cols.len() >= 5 && cols[0].eq_ignore_ascii_case("TCP") && cols[3] == "LISTENING" {
            let pid = cols[4].parse::<u32>().unwrap_or(0);
            ports.push(OpsPort {
                proto: "tcp".into(),
                local: cols[1].to_owned(),
                pid,
                name: String::new(),
            });
        }
    }
    ports
}

#[cfg(any(target_os = "macos", target_os = "freebsd"))]
async fn bsd_top_processes() -> Vec<OpsProcess> {
    let res = tokio::time::timeout(
        Duration::from_secs(3),
        Command::new("ps")
            .args(["-axo", "pid=,pcpu=,rss=,comm="])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await;
    let Ok(Ok(out)) = res else { return Vec::new() };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut list = Vec::new();
    for line in text.lines() {
        let mut it = line.split_ascii_whitespace();
        let Some(pid) = it.next().and_then(|s| s.parse::<u32>().ok()) else { continue };
        let Some(cpu) = it.next().and_then(|s| s.parse::<f64>().ok()) else { continue };
        let Some(rss_kb) = it.next().and_then(|s| s.parse::<u64>().ok()) else { continue };
        let name: String = it.collect::<Vec<_>>().join(" ");
        if !name.is_empty() {
            list.push(OpsProcess {
                pid,
                name,
                cpu: (cpu * 10.0).round() / 10.0,
                mem: rss_kb.saturating_mul(1024),
            });
        }
    }
    list.sort_by_key(|a| std::cmp::Reverse(a.mem));
    list.truncate(15);
    list
}

#[cfg(any(target_os = "macos", target_os = "freebsd"))]
async fn bsd_listening_sockets() -> Vec<OpsPort> {
    let res = tokio::time::timeout(
        Duration::from_secs(3),
        Command::new("netstat")
            .args(["-an", "-p", "tcp"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await;
    let Ok(Ok(out)) = res else { return Vec::new() };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut ports = Vec::new();
    for line in text.lines() {
        if ports.len() >= 24 {
            break;
        }
        if !line.contains("LISTEN") {
            continue;
        }
        let cols: Vec<&str> = line.split_ascii_whitespace().collect();
        if cols.len() >= 4 {
            ports.push(OpsPort {
                proto: cols[0].to_owned(),
                local: cols[3].to_owned(),
                pid: 0,
                name: String::new(),
            });
        }
    }
    ports
}

// ---- Action 2: Safe Whitelisted Unit / Container Restart ----

fn valid_unit_token(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= 64
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'@'))
}

enum RestartFailure {
    Failed(String),
    Unknown(String),
}

impl From<String> for RestartFailure {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl From<&str> for RestartFailure {
    fn from(message: &str) -> Self {
        Self::Failed(message.to_owned())
    }
}

async fn restart_whitelisted_unit(raw_target: &str, allowlist: &[String]) -> Result<String, RestartFailure> {
    let trimmed = raw_target.trim();
    if !allowlist.iter().any(|allowed| allowed == trimmed) {
        return Err("Restart target is not in the node's MONITOR_OPS_RESTART_ALLOWLIST".into());
    }
    let (kind, name) = trimmed
        .split_once(':')
        .ok_or_else(|| "重启目标格式须为 docker:<容器名>、systemd:<服务名> 或 win_svc:<服务名>".to_owned())?;

    let name = name.trim();
    if !valid_unit_token(name) || name.starts_with('-') {
        return Err("目标名称包含非法字符".into());
    }

    match kind.trim() {
        "docker" => restart_container_socket(name).await,
        "systemd" => {
            #[cfg(target_os = "linux")]
            {
                let unit = if name.ends_with(".service") { name.to_owned() } else { format!("{name}.service") };
                if unit == "monitor-agent.service" {
                    return Err("The monitoring Agent cannot restart its own service through this connection".into());
                }
                let out = tokio::time::timeout(
                    Duration::from_secs(10),
                    Command::new("systemctl")
                        .args(["restart", "--", &unit])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::piped())
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                .map_err(|_| RestartFailure::Unknown("systemctl restart timed out; check the service state".into()))?
                .map_err(|e| format!("无法执行 systemctl: {e}"))?;
                if out.status.success() {
                    Ok(format!("systemd 服务 {unit} 已重启"))
                } else {
                    Err(format!(
                        "重启 {unit} 失败: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ).into())
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                Err("当前节点并非 Linux 系统，不支持 systemd 服务重启".into())
            }
        }
        "win_svc" => {
            #[cfg(windows)]
            {
                if name.eq_ignore_ascii_case("LeeProbeAgent") {
                    return Err("The monitoring Agent cannot restart its own service through this connection".into());
                }
                let service = name.to_owned();
                tokio::task::spawn_blocking(move || crate::service_win::restart(&service))
                    .await
                    .map_err(|e| format!("Windows service restart worker: {e}"))?
                    .map(|()| format!("Windows 服务 {name} 已重启"))
                    .map_err(|e| RestartFailure::Unknown(format!("Windows service {name}: {e}. Check the current service state")))
            }
            #[cfg(not(windows))]
            {
                Err("当前节点并非 Windows 系统".into())
            }
        }
        other => Err(format!("不支持的目标前缀: {other}").into()),
    }
}

async fn restart_container_socket(name: &str) -> Result<String, RestartFailure> {
    #[cfg(unix)]
    {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixStream;

        let sockets = ["/var/run/docker.sock", "/run/docker.sock", "/run/podman/podman.sock"];
        for sock_path in sockets {
            let Ok(mut stream) = UnixStream::connect(sock_path).await else { continue };
            let req = format!(
                "POST /containers/{name}/restart?t=5 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            tokio::time::timeout(Duration::from_secs(3), stream.write_all(req.as_bytes()))
                .await
                .map_err(|_| RestartFailure::Unknown("Container restart request timed out".into()))?
                .map_err(|err| RestartFailure::Unknown(format!("Container request could not be sent: {err}")))?;
            let mut response = BufReader::new(stream.take(256));
            let mut head = String::new();
            tokio::time::timeout(Duration::from_secs(10), response.read_line(&mut head))
                .await
                .map_err(|_| RestartFailure::Unknown("Container restart timed out; check the container state".into()))?
                .map_err(|err| RestartFailure::Unknown(format!("Container status could not be read: {err}")))?;
            if head.starts_with("HTTP/1.1 204") || head.starts_with("HTTP/1.0 204") {
                return Ok(format!("容器 {name} 已成功重启"));
            }
            return Err(RestartFailure::Unknown(format!("Unexpected container restart response: {}", head.trim())));
        }
        Err("未能连接 Docker/Podman Socket（请确认 Agent 拥有 Socket 权限）".into())
    }
    #[cfg(not(unix))]
    {
        let _ = name;
        Err("当前系统暂不支持 Unix Socket 容器重启".into())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_recorded_request_can_be_retried_after_agent_restart() {
        let rng = SystemRandom::new();
        let mut random_name = [0u8; 16];
        rng.fill(&mut random_name).unwrap();
        let dir = std::env::temp_dir().join(format!("monitor-ops-test-{}", URL_SAFE_NO_PAD.encode(random_name)));
        fs::create_dir(&dir).unwrap();
        let key = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(key.as_ref()).unwrap();
        let public_key = pair.public_key().as_ref().try_into().unwrap();
        let identity = OpsIdentity::new("node-token", "wss://example.com/api/agent/ws", "install-fixture");
        let verifier = || OpsVerifier::new(Some(public_key), identity.clone(), Some(dir.clone()), vec![]);
        let payload = OpsPayload {
            v: 2,
            req_id: "durable-fixture".into(),
            node: identity.node.clone(),
            deployment: identity.deployment.clone(),
            action: "restart_unit".into(),
            target: "systemd:fixture.service".into(),
            exp: unix_now() + 120,
        };
        let sign = |payload: &OpsPayload| {
            let bytes = serde_json::to_vec(payload).unwrap();
            OpsExecParams {
                payload_b64: URL_SAFE_NO_PAD.encode(&bytes),
                sig_b64: URL_SAFE_NO_PAD.encode(pair.sign(&bytes).as_ref()),
                pubkey_b64: String::new(),
            }
        };

        let first = handle_ops_exec(&verifier(), sign(&payload)).await;
        assert_eq!(first.status, "finished");
        assert!(first.error.contains("ALLOWLIST"));
        let retry = handle_ops_exec(&verifier(), sign(&payload)).await;
        assert_eq!(retry.error, first.error);
        let different = OpsPayload { target: "systemd:other.service".into(), ..payload };
        let rejected = handle_ops_exec(&verifier(), sign(&different)).await;
        assert_eq!(rejected.status, "rejected");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ed25519_ops_verifies_signature_audience_and_max_ttl() {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_bytes: [u8; 32] = kp.public_key().as_ref().try_into().unwrap();
        let pub_b64 = URL_SAFE_NO_PAD.encode(pub_bytes);

        let parsed_pub = parse_admin_pubkey(&pub_b64).unwrap();
        assert_eq!(parsed_pub, pub_bytes);

        // 1. Unconfigured agent refuses by default (zero backdoor).
        let identity = OpsIdentity::new("test-token", "wss://example.com/api/agent/ws", "install-fixture");
        let unpinned = OpsVerifier::new(None, identity.clone(), None, vec![]);
        let now = 1_764_615_000i64;
        let payload = OpsPayload {
            v: 2,
            req_id: "req-001".into(),
            node: identity.node.clone(),
            deployment: identity.deployment.clone(),
            action: "inspect_top".into(),
            target: String::new(),
            exp: now + 60,
        };
        let payload_bytes = serde_json::to_vec(&payload).unwrap();
        let sig = kp.sign(&payload_bytes);
        let valid_env = OpsExecParams {
            payload_b64: URL_SAFE_NO_PAD.encode(&payload_bytes),
            sig_b64: URL_SAFE_NO_PAD.encode(sig.as_ref()),
            pubkey_b64: pub_b64.clone(),
        };
        assert!(unpinned.verify(&valid_env, now).is_err());

        let verifier = OpsVerifier::new(Some(pub_bytes), identity, None, vec![]);
        let verified = verifier.verify(&valid_env, now).unwrap();
        assert_eq!(verified, payload);
        let other = OpsVerifier::new(
            Some(pub_bytes),
            OpsIdentity::new("test-token", "wss://example.com/api/agent/ws", "other-install-fixture"),
            None,
            vec![],
        );
        assert!(other.verify(&valid_env, now).is_err());

        // 3. Tampered action with original signature is cryptographically rejected.
        let tampered_bytes = serde_json::to_vec(&OpsPayload {
            req_id: "req-002".into(),
            action: "upgrade_agent".into(),
            ..payload.clone()
        })
        .unwrap();
        let tampered_env = OpsExecParams {
            payload_b64: URL_SAFE_NO_PAD.encode(&tampered_bytes),
            sig_b64: valid_env.sig_b64.clone(),
            pubkey_b64: pub_b64.clone(),
        };
        assert!(verifier.verify(&tampered_env, now).is_err());

        // Old signatures can retrieve journal entries after expiration, but future TTL is bounded.
        let expired_bytes = serde_json::to_vec(&OpsPayload {
            req_id: "req-003".into(),
            exp: now + 600,
            ..payload
        })
        .unwrap();
        let exp_sig = kp.sign(&expired_bytes);
        let expired_env = OpsExecParams {
            payload_b64: URL_SAFE_NO_PAD.encode(&expired_bytes),
            sig_b64: URL_SAFE_NO_PAD.encode(exp_sig.as_ref()),
            pubkey_b64: pub_b64,
        };
        let exp_err = verifier.verify(&expired_env, now).unwrap_err();
        assert!(exp_err.error.contains("300s"), "{}", exp_err.error);
    }

    #[test]
    fn valid_unit_token_rejects_dot_segments() {
        assert!(valid_unit_token("nginx.service"));
        assert!(!valid_unit_token(""));
        assert!(!valid_unit_token("."));
        assert!(!valid_unit_token(".."));
    }
}
