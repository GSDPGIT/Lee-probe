//! v4.0 Zero-Trust Ed25519 Signed Remote Operations (`ops_exec` / `ops_result`).
//!
//! Security model:
//! - The Hub NEVER holds the admin's Ed25519 private key.
//! - Each Agent verifies every incoming `OpsExecParams` directly against its
//!   locally pinned 32-byte `MONITOR_ADMIN_PUBKEY` (`--admin-pubkey`), enforcing
//!   strict expiration (`exp`) and single-use `req_id` replay protection.
//! - Arbitrary shell execution is forbidden by design: only 3 deterministic
//!   operations (`inspect_top`, `restart_unit`, `upgrade_agent`) exist.

use std::collections::VecDeque;
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use tokio::process::Command;

const REPLAY_CACHE_CAP: usize = 256;
const MAX_CLOCK_SKEW_SECS: i64 = 30;
const MAX_TTL_SECS: i64 = 300;

#[derive(Debug, Clone, Deserialize)]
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
    pub action: String,
    #[serde(default)]
    pub target: String,
    pub exp: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpsProcess {
    pub pid: u32,
    pub name: String,
    pub cpu: f64,
    pub mem: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpsPort {
    pub proto: String,
    pub local: String,
    pub pid: u32,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct OpsData {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub processes: Vec<OpsProcess>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<OpsPort>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpsResult {
    pub req_id: String,
    pub ok: bool,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<OpsData>,
}

impl OpsResult {
    pub fn err(req_id: impl Into<String>, msg: impl Into<String>) -> Self {
        Self {
            req_id: req_id.into(),
            ok: false,
            error: msg.into(),
            data: None,
        }
    }

    pub fn ok(req_id: impl Into<String>, data: OpsData) -> Self {
        Self {
            req_id: req_id.into(),
            ok: true,
            error: String::new(),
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

pub struct OpsVerifier {
    pinned_pubkey: Option<[u8; 32]>,
    seen_reqs: VecDeque<String>,
}

impl OpsVerifier {
    pub fn new(pinned_pubkey: Option<[u8; 32]>) -> Self {
        Self {
            pinned_pubkey,
            seen_reqs: VecDeque::with_capacity(REPLAY_CACHE_CAP),
        }
    }

    pub fn verify(&mut self, params: &OpsExecParams, now_unix: i64) -> Result<OpsPayload, OpsResult> {
        let payload_bytes = decode_b64_flexible(&params.payload_b64)
            .ok_or_else(|| OpsResult::err("", "无法解码签名载荷 payload_b64"))?;

        let untrusted_req_id = serde_json::from_slice::<serde_json::Value>(&payload_bytes)
            .ok()
            .and_then(|v| v.get("req_id").and_then(|r| r.as_str()).map(str::to_owned))
            .unwrap_or_default();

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

        if payload.v != 1 {
            return Err(OpsResult::err(&payload.req_id, "不支持的指令协议版本"));
        }
        if payload.req_id.is_empty() || payload.req_id.len() > 128 {
            return Err(OpsResult::err(&payload.req_id, "无效的请求 req_id"));
        }
        if payload.exp < now_unix.saturating_sub(MAX_CLOCK_SKEW_SECS) {
            return Err(OpsResult::err(&payload.req_id, "签名指令已过期，请检查本地时钟后重试"));
        }
        if payload.exp > now_unix.saturating_add(MAX_TTL_SECS) {
            return Err(OpsResult::err(&payload.req_id, "指令有效期超出安全上限 (300s)"));
        }
        if self.seen_reqs.iter().any(|id| id == &payload.req_id) {
            return Err(OpsResult::err(&payload.req_id, "检测到重复的 req_id，重放请求已被拦截"));
        }

        if self.seen_reqs.len() >= REPLAY_CACHE_CAP {
            self.seen_reqs.pop_front();
        }
        self.seen_reqs.push_back(payload.req_id.clone());
        Ok(payload)
    }
}

pub async fn handle_ops_exec(verifier: &mut OpsVerifier, params: OpsExecParams, server_url: &str) -> OpsResult {
    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0));

    let payload = match verifier.verify(&params, now_unix) {
        Ok(p) => p,
        Err(res) => return res,
    };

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
        "restart_unit" => match restart_whitelisted_unit(&payload.target).await {
            Ok(msg) => OpsResult::ok(
                payload.req_id,
                OpsData {
                    message: msg,
                    ..OpsData::default()
                },
            ),
            Err(err) => OpsResult::err(payload.req_id, err),
        },
        "upgrade_agent" => match trigger_self_upgrade(server_url) {
            Ok(msg) => OpsResult::ok(
                payload.req_id,
                OpsData {
                    message: msg,
                    ..OpsData::default()
                },
            ),
            Err(err) => OpsResult::err(payload.req_id, err),
        },
        other => OpsResult::err(payload.req_id, format!("未知的受控动作: {other}")),
    }
}

// ---- Action 1: Read-Only Top 15 Processes & Listening Ports ----

async fn inspect_top_and_ports() -> (Vec<OpsProcess>, Vec<OpsPort>) {
    #[cfg(target_os = "linux")]
    {
        return (linux_top_processes(), linux_listening_sockets());
    }
    #[cfg(windows)]
    {
        return (windows_top_processes(), windows_listening_sockets().await);
    }
    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
    {
        return (bsd_top_processes().await, bsd_listening_sockets().await);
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
    list.sort_by(|a, b| b.mem.cmp(&a.mem));
    list.truncate(15);
    list
}

#[cfg(windows)]
async fn windows_listening_sockets() -> Vec<OpsPort> {
    use std::os::windows::process::CommandExt;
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
    list.sort_by(|a, b| b.mem.cmp(&a.mem));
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
        && s.len() <= 64
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'@'))
}

async fn restart_whitelisted_unit(raw_target: &str) -> Result<String, String> {
    let trimmed = raw_target.trim();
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
                let unit = if name.contains('.') { name.to_owned() } else { format!("{name}.service") };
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
                .map_err(|_| "systemctl restart 超时".to_owned())?
                .map_err(|e| format!("无法执行 systemctl: {e}"))?;
                if out.status.success() {
                    Ok(format!("systemd 服务 {unit} 已重启"))
                } else {
                    Err(format!(
                        "重启 {unit} 失败: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ))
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
                use std::os::windows::process::CommandExt;
                let _ = Command::new("sc.exe")
                    .creation_flags(0x0800_0000)
                    .args(["stop", name])
                    .output()
                    .await;
                tokio::time::sleep(Duration::from_secs(1)).await;
                let start = Command::new("sc.exe")
                    .creation_flags(0x0800_0000)
                    .args(["start", name])
                    .output()
                    .await
                    .map_err(|e| format!("无法调用 sc.exe: {e}"))?;
                if start.status.success() {
                    Ok(format!("Windows 服务 {name} 已重启"))
                } else {
                    Err(format!("启动 Windows 服务 {name} 失败"))
                }
            }
            #[cfg(not(windows))]
            {
                Err("当前节点并非 Windows 系统".into())
            }
        }
        other => Err(format!("不支持的目标前缀: {other}")),
    }
}

async fn restart_container_socket(name: &str) -> Result<String, String> {
    #[cfg(unix)]
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixStream;

        let sockets = ["/var/run/docker.sock", "/run/docker.sock", "/run/podman/podman.sock"];
        for sock_path in sockets {
            let Ok(mut stream) = UnixStream::connect(sock_path).await else { continue };
            let req = format!(
                "POST /containers/{name}/restart?t=5 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(req.as_bytes()).await.is_err() {
                continue;
            }
            let mut resp = [0u8; 256];
            let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut resp))
                .await
                .map_err(|_| "容器重启请求超时".to_owned())?
                .map_err(|e| format!("读取容器 Socket 失败: {e}"))?;
            let head = String::from_utf8_lossy(&resp[..n]);
            if head.starts_with("HTTP/1.1 204") || head.starts_with("HTTP/1.0 204") {
                return Ok(format!("容器 {name} 已成功重启"));
            }
            return Err(format!("容器守护进程返回非预期状态: {}", head.lines().next().unwrap_or("unknown")));
        }
        Err("未能连接 Docker/Podman Socket（请确认 Agent 拥有 Socket 权限）".into())
    }
    #[cfg(not(unix))]
    {
        let _ = name;
        Err("当前系统暂不支持 Unix Socket 容器重启".into())
    }
}

// ---- Action 3: Detached Self-Upgrade ----

fn trigger_self_upgrade(server_url: &str) -> Result<String, String> {
    let clean_url = server_url.trim().trim_end_matches('/');
    if clean_url.is_empty() || clean_url.bytes().any(|b| b.is_ascii_whitespace() || matches!(b, b'\'' | b'"' | b';' | b'|' | b'&' | b'`' | b'$')) {
        return Err("无效的 Hub 地址，已拒绝触发自升级".into());
    }

    #[cfg(unix)]
    {
        let script = format!("sleep 1 && curl -fsSL '{clean_url}/install.sh' | sh -s -- --upgrade");
        std::process::Command::new("sh")
            .args(["-c", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("拉起后台升级进程失败: {e}"))?;
        Ok("已在后台启动 Agent 原子自升级流程".into())
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let ps_cmd = format!(
            "Start-Sleep -Seconds 1; & ([scriptblock]::Create((irm '{clean_url}/install.ps1'))) -Upgrade"
        );
        std::process::Command::new("powershell.exe")
            .creation_flags(0x0800_0000)
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_cmd])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("拉起 Windows 后台升级失败: {e}"))?;
        Ok("已在后台启动 Windows Agent 自升级流程".into())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    #[test]
    fn ed25519_zero_trust_ops_verifies_valid_signature_and_blocks_tamper_expiry_and_replay() {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_bytes: [u8; 32] = kp.public_key().as_ref().try_into().unwrap();
        let pub_b64 = URL_SAFE_NO_PAD.encode(pub_bytes);

        let parsed_pub = parse_admin_pubkey(&pub_b64).unwrap();
        assert_eq!(parsed_pub, pub_bytes);

        // 1. Unconfigured agent refuses by default (zero backdoor).
        let mut unpinned = OpsVerifier::new(None);
        let now = 1_764_615_000i64;
        let payload = OpsPayload {
            v: 1,
            req_id: "req-001".into(),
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

        // 2. Valid signature succeeds once, then immediate replay is blocked!
        let mut verifier = OpsVerifier::new(Some(pub_bytes));
        let verified = verifier.verify(&valid_env, now).unwrap();
        assert_eq!(verified, payload);
        let replay = verifier.verify(&valid_env, now).unwrap_err();
        assert!(replay.error.contains("重放"), "{}", replay.error);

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

        // 4. Expired payload is rejected even with a valid signature.
        let expired_bytes = serde_json::to_vec(&OpsPayload {
            req_id: "req-003".into(),
            exp: now - 120,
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
        assert!(exp_err.error.contains("过期"), "{}", exp_err.error);
    }
}
