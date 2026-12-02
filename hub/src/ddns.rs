//! Native Dynamic DNS (DDNS) engine (v5.0 C11).
//!
//! Automatically synchronizes node public IPv4 / IPv6 addresses to Cloudflare,
//! DNSPod, Aliyun DNS (RFC 3986 + HMAC-SHA1 RPC signature), or custom HTTPS
//! Webhooks whenever an agent connects or changes exit/interface IP.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine as _;
use chrono::Utc;
use ring::hmac;
use serde::Deserialize;

use crate::api::{answer, err, App, BodyResult, Shared};
use crate::auth::Admin;
use crate::db::{DdnsRuleInput, DdnsRuleRow, Node};
use crate::netdiag::{is_public_ip, is_public_ipv4};

const DDNS_TIMEOUT: Duration = Duration::from_secs(10);

fn node_ddns_ipv4(node: &Node) -> Option<Ipv4Addr> {
    for cand in [&node.ipv4_pin, &node.ipv4, &node.ip, &node.ip_other] {
        if let Ok(v4) = cand.trim().parse::<Ipv4Addr>() {
            if is_public_ipv4(v4) {
                return Some(v4);
            }
        }
    }
    None
}

fn node_ddns_ipv6(node: &Node) -> Option<Ipv6Addr> {
    for cand in [&node.ipv6_pin, &node.ipv6, &node.ip, &node.ip_other] {
        if let Ok(v6) = cand.trim().parse::<Ipv6Addr>() {
            if is_public_ip(std::net::IpAddr::V6(v6)) {
                return Some(v6);
            }
        }
    }
    None
}

/// RFC 3986 percent-encoding required by Aliyun OpenAPI RPC signatures.
pub fn rfc3986_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Builds a signed Aliyun Alidns OpenAPI query string using `HMAC-SHA1`.
pub fn build_aliyun_signed_query(
    access_key_id: &str,
    access_key_secret: &str,
    extra_params: &[(&str, &str)],
    timestamp: &str,
    nonce: &str,
) -> String {
    let mut params: BTreeMap<&str, &str> = BTreeMap::new();
    params.insert("Format", "JSON");
    params.insert("Version", "2015-01-09");
    params.insert("AccessKeyId", access_key_id);
    params.insert("SignatureMethod", "HMAC-SHA1");
    params.insert("Timestamp", timestamp);
    params.insert("SignatureVersion", "1.0");
    params.insert("SignatureNonce", nonce);
    for &(k, v) in extra_params {
        params.insert(k, v);
    }

    let canonical: String = params
        .iter()
        .map(|(k, v)| format!("{}={}", rfc3986_encode(k), rfc3986_encode(v)))
        .collect::<Vec<_>>()
        .join("&");

    let string_to_sign = format!("GET&%2F&{}", rfc3986_encode(&canonical));
    let signing_key = format!("{access_key_secret}&");
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, signing_key.as_bytes());
    let sig = BASE64_STD.encode(hmac::sign(&key, string_to_sign.as_bytes()).as_ref());
    format!("{canonical}&Signature={}", rfc3986_encode(&sig))
}

fn split_sub_and_root<'a>(fqdn: &'a str, explicit_root: &'a str) -> Result<(&'a str, &'a str)> {
    let fqdn = fqdn.trim().trim_end_matches('.');
    let root = explicit_root.trim().trim_end_matches('.');
    if !root.is_empty() {
        if fqdn.eq_ignore_ascii_case(root) {
            return Ok(("@", root));
        }
        let suffix = format!(".{root}");
        if fqdn.len() > suffix.len() && fqdn[fqdn.len() - suffix.len()..].eq_ignore_ascii_case(&suffix) {
            return Ok((&fqdn[..fqdn.len() - suffix.len()], root));
        }
        return Ok((fqdn, root));
    }
    let parts: Vec<&str> = fqdn.split('.').collect();
    if parts.len() < 2 {
        bail!("invalid record_name: {fqdn}");
    }
    if parts.len() == 2 {
        return Ok(("@", fqdn));
    }
    let root_start = fqdn
        .rmatch_indices('.')
        .nth(1)
        .map(|(idx, _)| idx + 1)
        .unwrap_or(0);
    let sub = fqdn[..root_start.saturating_sub(1)].trim();
    Ok((if sub.is_empty() { "@" } else { sub }, &fqdn[root_start..]))
}

async fn sync_cloudflare(
    http: &reqwest::Client,
    zone_id: &str,
    record_name: &str,
    token: &str,
    rtype: &str,
    ip: &str,
) -> Result<()> {
    if zone_id.trim().is_empty() {
        bail!("Cloudflare DDNS 需要填写 Zone ID");
    }
    let list_url = format!(
        "https://api.cloudflare.com/client/v4/zones/{}/dns_records?type={}&name={}",
        rfc3986_encode(zone_id.trim()),
        rfc3986_encode(rtype),
        rfc3986_encode(record_name.trim())
    );
    let list_resp: serde_json::Value = tokio::time::timeout(
        DDNS_TIMEOUT,
        http.get(&list_url).bearer_auth(token.trim()).send(),
    )
    .await
    .map_err(|_| anyhow!("Cloudflare API timeout"))??
    .json()
    .await?;

    if list_resp.get("success").and_then(|v| v.as_bool()) != Some(true) {
        bail!("Cloudflare 查询记录失败");
    }

    let existing = list_resp
        .get("result")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first());

    if let Some(rec) = existing {
        let rec_id = rec
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("Cloudflare record missing id"))?;
        if rec.get("content").and_then(|v| v.as_str()) == Some(ip) {
            return Ok(());
        }
        let proxied = rec.get("proxied").and_then(|v| v.as_bool()).unwrap_or(false);
        let ttl = rec.get("ttl").and_then(|v| v.as_u64()).unwrap_or(60);
        let put_url = format!(
            "https://api.cloudflare.com/client/v4/zones/{}/dns_records/{}",
            rfc3986_encode(zone_id.trim()),
            rfc3986_encode(rec_id)
        );
        let body = serde_json::json!({
            "type": rtype,
            "name": record_name.trim(),
            "content": ip,
            "ttl": ttl,
            "proxied": proxied,
        });
        let upd: serde_json::Value = tokio::time::timeout(
            DDNS_TIMEOUT,
            http.put(&put_url).bearer_auth(token.trim()).json(&body).send(),
        )
        .await
        .map_err(|_| anyhow!("Cloudflare update timeout"))??
        .json()
        .await?;
        if upd.get("success").and_then(|v| v.as_bool()) != Some(true) {
            bail!("Cloudflare 更新记录失败");
        }
    } else {
        let post_url = format!(
            "https://api.cloudflare.com/client/v4/zones/{}/dns_records",
            rfc3986_encode(zone_id.trim())
        );
        let body = serde_json::json!({
            "type": rtype,
            "name": record_name.trim(),
            "content": ip,
            "ttl": 60,
            "proxied": false,
        });
        let created: serde_json::Value = tokio::time::timeout(
            DDNS_TIMEOUT,
            http.post(&post_url).bearer_auth(token.trim()).json(&body).send(),
        )
        .await
        .map_err(|_| anyhow!("Cloudflare create timeout"))??
        .json()
        .await?;
        if created.get("success").and_then(|v| v.as_bool()) != Some(true) {
            bail!("Cloudflare 创建记录失败");
        }
    }
    Ok(())
}

async fn sync_dnspod(
    http: &reqwest::Client,
    zone_id: &str,
    record_name: &str,
    token: &str,
    rtype: &str,
    ip: &str,
) -> Result<()> {
    let (sub, domain) = split_sub_and_root(record_name, zone_id)?;
    let list_form = [
        ("login_token", token.trim()),
        ("format", "json"),
        ("domain", domain),
        ("sub_domain", sub),
        ("record_type", rtype),
    ];
    let list_resp: serde_json::Value = tokio::time::timeout(
        DDNS_TIMEOUT,
        http.post("https://dnsapi.cn/Record.List").form(&list_form).send(),
    )
    .await
    .map_err(|_| anyhow!("DNSPod timeout"))??
    .json()
    .await?;

    let existing = list_resp
        .get("records")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first());

    if let Some(rec) = existing {
        if rec.get("value").and_then(|v| v.as_str()) == Some(ip) {
            return Ok(());
        }
        let rec_id = rec.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let line_id = rec.get("line_id").and_then(|v| v.as_str()).unwrap_or("0");
        let mod_form = [
            ("login_token", token.trim()),
            ("format", "json"),
            ("domain", domain),
            ("record_id", rec_id),
            ("sub_domain", sub),
            ("record_type", rtype),
            ("record_line_id", line_id),
            ("value", ip),
        ];
        let upd: serde_json::Value = tokio::time::timeout(
            DDNS_TIMEOUT,
            http.post("https://dnsapi.cn/Record.Modify").form(&mod_form).send(),
        )
        .await
        .map_err(|_| anyhow!("DNSPod modify timeout"))??
        .json()
        .await?;
        if upd.pointer("/status/code").and_then(|v| v.as_str()) != Some("1") {
            bail!("DNSPod 修改记录失败");
        }
    } else {
        let create_form = [
            ("login_token", token.trim()),
            ("format", "json"),
            ("domain", domain),
            ("sub_domain", sub),
            ("record_type", rtype),
            ("record_line", "默认"),
            ("value", ip),
        ];
        let created: serde_json::Value = tokio::time::timeout(
            DDNS_TIMEOUT,
            http.post("https://dnsapi.cn/Record.Create").form(&create_form).send(),
        )
        .await
        .map_err(|_| anyhow!("DNSPod create timeout"))??
        .json()
        .await?;
        if created.pointer("/status/code").and_then(|v| v.as_str()) != Some("1") {
            bail!("DNSPod 创建记录失败");
        }
    }
    Ok(())
}

async fn sync_aliyun(
    http: &reqwest::Client,
    zone_id: &str,
    record_name: &str,
    token: &str,
    rtype: &str,
    ip: &str,
) -> Result<()> {
    let (ak_id, ak_secret) = if let Some((id, sec)) = token.trim().split_once(':') {
        (id.trim(), sec.trim())
    } else {
        (zone_id.trim(), token.trim())
    };
    if ak_id.is_empty() || ak_secret.is_empty() {
        bail!("阿里云 DDNS 需要 AccessKeyId（填在 Zone ID 或以 id:secret 形式填在 Token）");
    }
    let ts = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let nonce1 = hex::encode(rand::random::<[u8; 8]>());
    let query1 = build_aliyun_signed_query(
        ak_id,
        ak_secret,
        &[
            ("Action", "DescribeSubDomainRecords"),
            ("SubDomain", record_name.trim()),
            ("Type", rtype),
        ],
        &ts,
        &nonce1,
    );
    let url1 = format!("https://alidns.aliyuncs.com/?{query1}");
    let desc: serde_json::Value = tokio::time::timeout(DDNS_TIMEOUT, http.get(&url1).send())
        .await
        .map_err(|_| anyhow!("Aliyun DNS timeout"))??
        .json()
        .await?;

    if let Some(code) = desc.get("Code").and_then(|v| v.as_str()) {
        bail!("阿里云查询失败: {code}");
    }

    let existing = desc
        .pointer("/DomainRecords/Record")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first());

    let nonce2 = hex::encode(rand::random::<[u8; 8]>());
    let query2 = if let Some(rec) = existing {
        if rec.get("Value").and_then(|v| v.as_str()) == Some(ip) {
            return Ok(());
        }
        let rec_id = rec
            .get("RecordId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("Aliyun RecordId missing"))?;
        let rr = rec.get("RR").and_then(|v| v.as_str()).unwrap_or("@");
        build_aliyun_signed_query(
            ak_id,
            ak_secret,
            &[
                ("Action", "UpdateDomainRecord"),
                ("RecordId", rec_id),
                ("RR", rr),
                ("Type", rtype),
                ("Value", ip),
            ],
            &ts,
            &nonce2,
        )
    } else {
        let (rr, root) = split_sub_and_root(record_name, "")?;
        build_aliyun_signed_query(
            ak_id,
            ak_secret,
            &[
                ("Action", "AddDomainRecord"),
                ("DomainName", root),
                ("RR", rr),
                ("Type", rtype),
                ("Value", ip),
            ],
            &ts,
            &nonce2,
        )
    };
    let url2 = format!("https://alidns.aliyuncs.com/?{query2}");
    let upd: serde_json::Value = tokio::time::timeout(DDNS_TIMEOUT, http.get(&url2).send())
        .await
        .map_err(|_| anyhow!("Aliyun DNS update timeout"))??
        .json()
        .await?;
    if let Some(code) = upd.get("Code").and_then(|v| v.as_str()) {
        bail!("阿里云更新失败: {code}");
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn sync_webhook(
    http: &reqwest::Client,
    zone_id: &str,
    record_name: &str,
    token: &str,
    rtype: &str,
    ip: &str,
    ipv4_str: &str,
    ipv6_str: &str,
) -> Result<()> {
    let raw_tpl = if !token.trim().is_empty() { token.trim() } else { zone_id.trim() };
    let rendered = raw_tpl
        .replace("{{ip}}", &rfc3986_encode(ip))
        .replace("{{ipv4}}", &rfc3986_encode(ipv4_str))
        .replace("{{ipv6}}", &rfc3986_encode(ipv6_str))
        .replace("{{domain}}", &rfc3986_encode(record_name.trim()))
        .replace("{{type}}", rtype);
    if !crate::notify::valid_public_https_url(&rendered) {
        bail!("Webhook DDNS 仅允许公网 HTTPS 地址");
    }
    let resp = if raw_tpl.contains("{{ip}}") || raw_tpl.contains("{{ipv4}}") || raw_tpl.contains("{{ipv6}}") {
        tokio::time::timeout(DDNS_TIMEOUT, http.get(&rendered).send())
            .await
            .map_err(|_| anyhow!("Webhook DDNS timeout"))??
    } else {
        let payload = serde_json::json!({
            "domain": record_name.trim(),
            "type": rtype,
            "ip": ip,
            "ipv4": ipv4_str,
            "ipv6": ipv6_str,
        });
        tokio::time::timeout(DDNS_TIMEOUT, http.post(&rendered).json(&payload).send())
            .await
            .map_err(|_| anyhow!("Webhook DDNS timeout"))??
    };
    if !resp.status().is_success() {
        bail!("Webhook DDNS 返回 HTTP {}", resp.status().as_u16());
    }
    Ok(())
}

pub async fn execute_rule_sync(app: &App, rule: &DdnsRuleRow) -> Result<String> {
    let node = app
        .db
        .node(rule.node_id)?
        .ok_or_else(|| anyhow!("关联节点不存在"))?;
    let v4 = node_ddns_ipv4(&node).map(|ip| ip.to_string()).unwrap_or_default();
    let v6 = node_ddns_ipv6(&node).map(|ip| ip.to_string()).unwrap_or_default();

    let mut targets: Vec<(&str, &str)> = Vec::new();
    match rule.ip_mode.as_str() {
        "ipv6" => {
            if v6.is_empty() {
                bail!("节点当前无可用公网 IPv6");
            }
            targets.push(("AAAA", &v6));
        }
        "both" | "dual" => {
            if !v4.is_empty() {
                targets.push(("A", &v4));
            }
            if !v6.is_empty() {
                targets.push(("AAAA", &v6));
            }
            if targets.is_empty() {
                bail!("节点当前无可用公网 IPv4/IPv6");
            }
        }
        _ => {
            if v4.is_empty() {
                bail!("节点当前无可用公网 IPv4");
            }
            targets.push(("A", &v4));
        }
    }

    let mut synced = Vec::new();
    for (rtype, ip) in targets {
        match rule.provider.as_str() {
            "cloudflare" => {
                sync_cloudflare(&app.http, &rule.zone_id, &rule.record_name, &rule.token, rtype, ip).await?;
            }
            "dnspod" => {
                sync_dnspod(&app.http, &rule.zone_id, &rule.record_name, &rule.token, rtype, ip).await?;
            }
            "aliyun" => {
                sync_aliyun(&app.http, &rule.zone_id, &rule.record_name, &rule.token, rtype, ip).await?;
            }
            "webhook" => {
                sync_webhook(
                    &app.http,
                    &rule.zone_id,
                    &rule.record_name,
                    &rule.token,
                    rtype,
                    ip,
                    &v4,
                    &v6,
                )
                .await?;
            }
            other => bail!("不支持的 DDNS 服务商: {other}"),
        }
        synced.push(ip.to_owned());
    }
    Ok(synced.join(","))
}

pub async fn sync_rule_and_record(app: &App, rule: &DdnsRuleRow) -> Result<String> {
    let now = Utc::now().timestamp();
    match execute_rule_sync(app, rule).await {
        Ok(ip_str) => {
            let _ = app.db.save_ddns_sync_result(rule.id, &ip_str, now, "");
            Ok(ip_str)
        }
        Err(e) => {
            let msg = e.to_string();
            let _ = app.db.save_ddns_sync_result(rule.id, "", now, &msg);
            Err(e)
        }
    }
}

pub fn trigger_for_node(app: Shared, node_id: i64) {
    let Ok(rules) = app.db.ddns_rules_for_node(node_id) else { return };
    if rules.is_empty() {
        return;
    }
    tokio::spawn(async move {
        for rule in rules {
            let _ = sync_rule_and_record(&app, &rule).await;
        }
    });
}

// ---- HTTP Handlers ----

fn default_provider() -> String {
    "cloudflare".into()
}
fn default_ip_mode() -> String {
    "ipv4".into()
}
fn default_enabled() -> bool {
    true
}

#[derive(Deserialize)]
pub struct DdnsRuleBody {
    pub node_id: i64,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub zone_id: String,
    pub record_name: String,
    #[serde(default)]
    pub token: String,
    #[serde(default = "default_ip_mode")]
    pub ip_mode: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

fn validate_ddns_body(b: DdnsRuleBody, is_create: bool) -> Result<DdnsRuleInput, Response> {
    if b.node_id <= 0 {
        return Err(answer(StatusCode::BAD_REQUEST, "请选择要绑定的节点"));
    }
    let provider = b.provider.trim().to_ascii_lowercase();
    if !matches!(provider.as_str(), "cloudflare" | "dnspod" | "aliyun" | "webhook") {
        return Err(answer(StatusCode::BAD_REQUEST, "不支持的 DDNS 服务商"));
    }
    let ip_mode = match b.ip_mode.trim().to_ascii_lowercase().as_str() {
        "ipv4" => "ipv4".to_owned(),
        "ipv6" => "ipv6".to_owned(),
        "both" | "dual" => "both".to_owned(),
        _ => return Err(answer(StatusCode::BAD_REQUEST, "ip_mode 必须为 ipv4、ipv6 或 both")),
    };
    let record_name = match crate::netdiag::validate_watch_domain(&b.record_name) {
        Ok(d) => d,
        Err(e) => return Err(answer(StatusCode::BAD_REQUEST, e.to_string())),
    };
    let zone_id = b.zone_id.trim().to_owned();
    let token = b.token.trim().to_owned();
    if zone_id.len() > 256 || token.len() > 1024 {
        return Err(answer(StatusCode::BAD_REQUEST, "Zone ID 或凭据长度超出限制"));
    }
    if is_create && token.is_empty() && !(provider == "webhook" && !zone_id.is_empty()) {
        return Err(answer(StatusCode::BAD_REQUEST, "请填写 DDNS API Token / 密钥"));
    }
    if provider == "webhook" {
        let candidate = if !token.is_empty() { &token } else { &zone_id };
        if !candidate.is_empty() {
            let probe = candidate
                .replace("{{ip}}", "1.1.1.1")
                .replace("{{ipv4}}", "1.1.1.1")
                .replace("{{ipv6}}", "2606:4700::1")
                .replace("{{domain}}", &record_name)
                .replace("{{type}}", "A");
            if !crate::notify::valid_public_https_url(&probe) {
                return Err(answer(StatusCode::BAD_REQUEST, "Webhook DDNS 仅支持公网 HTTPS 地址"));
            }
        }
    }
    Ok(DdnsRuleInput {
        node_id: b.node_id,
        provider,
        zone_id,
        record_name,
        token,
        ip_mode,
        enabled: b.enabled,
    })
}

pub async fn list_ddns_rules(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.ddns_rules() {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => err(e),
    }
}

pub async fn create_ddns_rule(
    _: Admin,
    State(app): State<Shared>,
    body: BodyResult<DdnsRuleBody>,
) -> Response {
    let Json(b) = match body {
        Ok(v) => v,
        Err(e) => return answer(StatusCode::BAD_REQUEST, e.body_text()),
    };
    let input = match validate_ddns_body(b, true) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let id = match app.db.create_ddns_rule(&input) {
        Ok(id) => id,
        Err(e) => return err(e),
    };
    let row = app.db.ddns_rule(id).ok().flatten();
    if input.enabled {
        let hub = app.clone();
        tokio::spawn(async move {
            if let Ok(Some(rule)) = hub.db.ddns_rule(id) {
                let _ = sync_rule_and_record(&hub, &rule).await;
            }
        });
    }
    match row {
        Some(r) => Json(r).into_response(),
        None => Json(serde_json::json!({ "id": id, "ok": true })).into_response(),
    }
}

pub async fn update_ddns_rule(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: BodyResult<DdnsRuleBody>,
) -> Response {
    let Json(b) = match body {
        Ok(v) => v,
        Err(e) => return answer(StatusCode::BAD_REQUEST, e.body_text()),
    };
    let input = match validate_ddns_body(b, false) {
        Ok(v) => v,
        Err(r) => return r,
    };
    match app.db.update_ddns_rule(id, &input) {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => err(e),
    }
}

pub async fn delete_ddns_rule(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    match app.db.delete_ddns_rule(id) {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => err(e),
    }
}

pub async fn sync_ddns_rule_now(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    let rule = match app.db.ddns_rule(id) {
        Ok(Some(r)) => r,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => return err(e),
    };
    match sync_rule_and_record(&app, &rule).await {
        Ok(ip) => Json(serde_json::json!({ "ok": true, "ip": ip })).into_response(),
        Err(e) => answer(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aliyun_rpc_signature_and_fqdn_split_are_deterministic() {
        let q = build_aliyun_signed_query(
            "testid",
            "testsecret",
            &[("Action", "DescribeSubDomainRecords"), ("SubDomain", "hk1.example.com")],
            "2026-12-02T00:00:00Z",
            "nonce123",
        );
        assert!(q.contains("AccessKeyId=testid"));
        assert!(q.contains("Signature="));

        assert_eq!(split_sub_and_root("hk1.example.com", "").unwrap(), ("hk1", "example.com"));
        assert_eq!(split_sub_and_root("a.b.example.com", "example.com").unwrap(), ("a.b", "example.com"));
        assert_eq!(split_sub_and_root("example.com", "example.com").unwrap(), ("@", "example.com"));
    }
}
