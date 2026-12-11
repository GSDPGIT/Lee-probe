//! Outbound alerts through a Telegram bot, a webhook with a JSON body template,
//! or both. Channels are read from the settings at send time, so a panel edit
//! applies to the next alert.
//!
//! Events: a node going offline and returning, a billing period's traffic
//! crossing the threshold and the full allowance, expiry dates approaching or
//! rolled forward, and a sign-in to the panel.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::IpAddr;
use std::sync::OnceLock;
use std::time::Duration;

use anyhow::Result;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine as _;
use chrono::{DateTime, Datelike, NaiveDate, TimeZone, Timelike, Utc};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tracing::{debug, warn};

use crate::api::{answer, fail, Admin};
use crate::db::{AlertLogInput, NotifyChannelInput, NotifyChannelRow};
use crate::recurring::Recurring;
use crate::zone::Zone;
use crate::{App, Shared};

/// One alert. `node` lists the node names it concerns, comma-separated, and is
/// empty for a sign-in.
#[derive(Debug, Clone, Default)]
pub struct Note {
    pub event: &'static str,
    pub node: String,
    pub groups: Vec<String>,
    pub title: String,
    pub message: String,
    /// Unix seconds, stamped when queued: delivery can trail the event by minutes
    /// while a channel is retried.
    pub time: i64,
}

/// Alerts awaiting delivery. A channel that stays down holds each alert for
/// about a minute per channel (`ATTEMPTS` × the 15 s client timeout plus the
/// pauses), so the queue can fill; beyond it alerts are dropped with a warning
/// rather than held in memory without bound.
pub const QUEUE: usize = 64;
const ATTEMPTS: u32 = 3;
const RETRY: Duration = Duration::from_secs(10);

/// Nodes listed in one alert before the rest are only counted. Discord rejects a
/// message over 2000 characters and WeCom one over 2048 bytes, and an outage on
/// the hub's side names every node at once; twenty lines of typical names stay
/// within both.
const LISTED: usize = 20;

/// How often connectivity and traffic are examined. An offline alert therefore
/// trails the grace period by at most this interval.
const SWEEP: Duration = Duration::from_secs(30);

/// A node that returned from an absence longer than the grace period within
/// `FLAP_WINDOW` of going away again is flapping, and that absence is reported
/// only once it lasts `FLAP_GRACE`. Simulated over an hour at the default grace,
/// a node up for one minute and down for four otherwise sends 23 alerts.
const FLAP_WINDOW: i64 = 3_600;
const FLAP_GRACE: i64 = 1_800;
/// Minimum seconds before the same container/service/homelab item may re-alert after a flap.
const ITEM_ALERT_COOLDOWN: i64 = 300;

pub const DEFAULT_BODY: &str =
    r#"{"event":"{{event}}","node":"{{node}}","title":"{{title}}","message":"{{message}}"}"#;
pub const DEFAULT_TEXT: &str = "{{title}}\n{{message}}";

/// Numeric settings as `(key, min, max, default, the panel's name for it)`.
const NUMBERS: [(&str, i64, i64, i64, &str); 11] = [
    // Minutes a node may stay away before it is reported. Agents reconnect within
    // seconds of a network or hub interruption, which one minute already covers.
    // Capped at FLAP_GRACE: a longer grace would outwait a flapping node too, and
    // the absence clock, kept in memory, restarts with the hub, so every restart
    // during an outage would delay its alert by up to one more grace period.
    // Nodes expected to stay down for hours have their alerts switched off.
    ("notify_grace", 1, FLAP_GRACE / 60, 3, "离线宽限期"),
    // Percent of the allowance that raises the first traffic alert; 0 disables
    // traffic alerts.
    ("notify_traffic", 0, 100, 80, "流量提醒"),
    // Days ahead an expiry is listed; 0 disables both expiry reminders and
    // renewal notices.
    ("notify_expiry", 0, 365, 7, "到期提醒"),
    ("notify_cpu", 0, 100, 0, "CPU 告警阈值"),
    ("notify_mem", 0, 100, 0, "内存告警阈值"),
    ("notify_disk", 0, 100, 0, "磁盘告警阈值"),
    ("notify_loss", 0, 100, 0, "丢包告警阈值"),
    ("notify_loss_mins", 0, 30, 0, "丢包防抖时长"),
    ("notify_metric_mins", 0, 30, 0, "负载防抖时长"),
    ("notify_cert", 0, 365, 14, "证书到期提醒"),
    ("digest_hour", 0, 23, 9, "简报推送时间"),
];

/// Consecutive sweeps at or above a metric threshold required before firing.
const HYSTERESIS_SWEEPS: u8 = 3;
/// Percentage-point deadband below a metric threshold required to clear an active alert.
const HYSTERESIS_DEADBAND: i64 = 5;

/// Credentials, reported to the panel only as set or unset. A webhook URL is
/// commonly the credential itself (Discord, Slack, DingTalk, WeCom, Bark).
const SECRETS: [&str; 3] = ["notify_telegram_token", "notify_webhook_url", "notify_webhook_headers"];

fn number(app: &App, key: &str) -> i64 {
    let Some((_, min, max, default, _)) = NUMBERS.iter().copied().find(|(k, ..)| *k == key) else {
        return 0;
    };
    app.db.get(key).and_then(|v| v.parse().ok()).filter(|n| (min..=max).contains(n)).unwrap_or(default)
}

fn setting(app: &App, key: &str) -> Option<String> {
    app.db.get(key).filter(|v| !v.is_empty())
}

/// A template setting, where empty means `default`.
fn template(app: &App, key: &str, default: &str) -> String {
    setting(app, key).unwrap_or_else(|| default.into())
}

/// The notification half of `GET /api/settings`, defaults filled in so that the
/// panel can echo every value back unchanged.
pub fn settings(app: &App, out: &mut serde_json::Map<String, Value>) {
    for (key, ..) in NUMBERS {
        out.insert(key.into(), json!(number(app, key).to_string()));
    }
    out.insert("notify_login".into(), json!(if login_alerts(app) { "on" } else { "off" }));
    out.insert("notify_container".into(), json!(if container_alerts(app) { "on" } else { "off" }));
    out.insert("notify_smart".into(), json!(if smart_alerts(app) { "on" } else { "off" }));
    out.insert("notify_service".into(), json!(if service_alerts(app) { "on" } else { "off" }));
    out.insert("notify_oom".into(), json!(if oom_alerts(app) { "on" } else { "off" }));
    out.insert("notify_ssh".into(), json!(if ssh_alerts(app) { "on" } else { "off" }));
    out.insert("notify_rbl".into(), json!(if app.db.get("notify_rbl").as_deref() == Some("off") { "off" } else { "on" }));
    out.insert("notify_domain".into(), json!(if app.db.get("notify_domain").as_deref() == Some("off") { "off" } else { "on" }));
    out.insert("notify_push".into(), json!(if app.db.get("notify_push").as_deref() == Some("off") { "off" } else { "on" }));
    out.insert("notify_homelab".into(), json!(if homelab_alerts(app) { "on" } else { "off" }));
    out.insert(
        "digest_schedule".into(),
        json!(
            app.db
                .get("digest_schedule")
                .filter(|v| matches!(v.as_str(), "off" | "daily" | "weekly"))
                .unwrap_or_else(|| "off".into())
        ),
    );
    out.insert("notify_groups".into(), json!(app.db.get("notify_groups").unwrap_or_default()));
    out.insert("notify_telegram_chat".into(), json!(app.db.get("notify_telegram_chat").unwrap_or_default()));
    out.insert("notify_telegram_text".into(), json!(template(app, "notify_telegram_text", DEFAULT_TEXT)));
    out.insert("notify_webhook_body".into(), json!(template(app, "notify_webhook_body", DEFAULT_BODY)));
    for key in SECRETS {
        out.insert(format!("{key}_set"), json!(setting(app, key).is_some()));
    }
}

/// What a notification setting is stored as. The Telegram text equal to its
/// default is stored empty, which follows the default: the panel shows the
/// default text and saves it back unchanged, and stored as given it would keep
/// a hub on that text after a release changes the default. The webhook body is
/// stored as given even then: it is the format the receiving end parses, which
/// a release must not change under a configured receiver.
pub fn stored<'a>(key: &str, value: &'a str) -> &'a str {
    if key == "notify_telegram_text" && value == DEFAULT_TEXT {
        ""
    } else {
        value
    }
}

/// Clears a Telegram text that an earlier release stored equal to the default,
/// so it follows the default as one saved now would.
pub fn unpin_default_text(app: &App) -> anyhow::Result<()> {
    if app.db.get("notify_telegram_text").as_deref() == Some(DEFAULT_TEXT) {
        app.db.set("notify_telegram_text", "")?;
    }
    Ok(())
}

/// Why a notification setting cannot be stored, or `None` when it can.
pub fn setting_error(key: &str, value: &str) -> Option<String> {
    if let Some((_, min, max, _, label)) = NUMBERS.iter().find(|(k, ..)| *k == key) {
        let fits = value.parse::<i64>().is_ok_and(|n| (*min..=*max).contains(&n));
        return (!fits).then(|| format!("{label}要填 {min} 到 {max} 之间的整数"));
    }
    let only = |s: &str, extra: &[u8]| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let problem = match key {
        "notify_login" => (!matches!(value, "on" | "off")).then_some("登录提醒只能是 on 或 off"),
        "notify_container" => (!matches!(value, "on" | "off")).then_some("容器异常提醒只能是 on 或 off"),
        "notify_smart" => (!matches!(value, "on" | "off")).then_some("硬盘 S.M.A.R.T. 提醒只能是 on 或 off"),
        "notify_service" => (!matches!(value, "on" | "off")).then_some("守护服务提醒只能是 on 或 off"),
        "notify_oom" => (!matches!(value, "on" | "off")).then_some("OOM 击杀提醒只能是 on 或 off"),
        "notify_ssh" => (!matches!(value, "on" | "off")).then_some("SSH 爆破提醒只能是 on 或 off"),
        "notify_rbl" => (!matches!(value, "on" | "off")).then_some("RBL 黑名单提醒只能是 on 或 off"),
        "notify_domain" => (!matches!(value, "on" | "off")).then_some("域名与证书提醒只能是 on 或 off"),
        "notify_push" => (!matches!(value, "on" | "off")).then_some("心跳看门狗提醒只能是 on 或 off"),
        "notify_homelab" => (!matches!(value, "on" | "off")).then_some("Homelab 硬件提醒只能是 on 或 off"),
        "notify_groups" => {
            (value.len() > 512 || value.chars().any(char::is_control))
                .then_some("告警生效分组列表过长或包含非法控制字符")
        }
        "digest_schedule" => {
            (!matches!(value, "off" | "daily" | "weekly")).then_some("定期简报周期只能是 off、daily 或 weekly")
        }
        "notify_webhook_headers" => return parse_headers(value).err(),
        // Empty clears a channel's field, or restores a template's default.
        "notify_telegram_token"
        | "notify_telegram_chat"
        | "notify_webhook_url"
        | "notify_telegram_text"
        | "notify_webhook_body"
            if value.is_empty() =>
        {
            None
        }
        "notify_telegram_text" => None,
        // Interpolated into the request path, so only the shape BotFather issues
        // is accepted.
        "notify_telegram_token" => {
            (!value.split_once(':').is_some_and(|(id, secret)| digits(id) && only(secret, b"_-")))
                .then_some("Telegram Bot Token 的格式应为 123456:ABC-DEF")
        }
        "notify_telegram_chat" => {
            let valid = match value.strip_prefix('@') {
                Some(name) => only(name, b"_"),
                None => digits(value.strip_prefix('-').unwrap_or(value)),
            };
            (!valid).then_some("Telegram Chat ID 要填数字 ID 或 @用户名")
        }
        // Plain http is accepted: a relay on the hub's own host or network is a
        // common target, and only an admin can set this.
        "notify_webhook_url" => (!reqwest::Url::parse(value)
            .is_ok_and(|u| matches!(u.scheme(), "http" | "https")))
        .then_some("Webhook URL 必须以 http:// 或 https:// 开头"),
        "notify_webhook_body" => {
            serde_json::from_str::<Value>(&render(value, &sample(), r#"s"i\te"#, Zone::System, true))
                .is_err()
                .then_some("Webhook 请求体填入内容后必须是合法的 JSON，占位符要放在引号里")
        }
        _ => return Some(format!("没有这个设置项：{key}")),
    };
    problem.map(Into::into)
}

/// Values that exercise every escape the body template must survive.
fn sample() -> Note {
    Note {
        event: "test",
        node: r#"a"b\c"#.into(),
        title: "{{message}}".into(),
        message: "line\nline".into(),
        ..Default::default()
    }
}

/// `Name: value`, one per line. Values are never echoed in an error: they are
/// typically the credential.
fn parse_headers(text: &str) -> Result<Vec<(HeaderName, HeaderValue)>, String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            let (name, value) = line.split_once(':').ok_or("Webhook 请求头每行要写成「名称: 值」")?;
            let name = HeaderName::try_from(name.trim())
                .map_err(|_| format!("Webhook 请求头名称 {:?} 不合法", name.trim()))?;
            let value = HeaderValue::try_from(value.trim())
                .map_err(|_| format!("Webhook 请求头 {name} 的值不合法"))?;
            Ok((name, value))
        })
        .collect()
}

/// Substitutes the placeholders in a single pass, JSON-escaping each value when
/// `json` is set so it is valid inside a string literal. A second pass would also
/// substitute placeholders contained in the inserted values, such as a node name.
fn render(template: &str, note: &Note, site: &str, zone: Zone, json: bool) -> String {
    let time = clock(note.time, zone);
    let fields = [
        ("{{event}}", note.event),
        ("{{node}}", note.node.as_str()),
        ("{{title}}", note.title.as_str()),
        ("{{message}}", note.message.as_str()),
        ("{{site}}", site),
        ("{{time}}", time.as_str()),
    ];
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(at) = rest.find("{{") {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        match fields.iter().find(|(key, _)| rest.starts_with(key)) {
            Some((key, value)) => {
                if json {
                    let quoted = Value::from(*value).to_string();
                    out.push_str(&quoted[1..quoted.len() - 1]);
                } else {
                    out.push_str(value);
                }
                rest = &rest[key.len()..];
            }
            None => {
                out.push_str("{{");
                rest = &rest[2..];
            }
        }
    }
    out.push_str(rest);
    out
}

enum Channel {
    Telegram { id: i64, label: String, token: String, chat: String, text: String },
    Bark { id: i64, label: String, url: String, secret: String },
    Feishu { id: i64, label: String, url: String, secret: String },
    Dingtalk { id: i64, label: String, url: String, secret: String },
    Wecom { id: i64, label: String, url: String },
    Discord { id: i64, label: String, url: String },
    Webhook { id: i64, label: String, url: String, headers: String, body: String },
}

impl Channel {
    fn id(&self) -> i64 {
        match self {
            Channel::Telegram { id, .. }
            | Channel::Bark { id, .. }
            | Channel::Feishu { id, .. }
            | Channel::Dingtalk { id, .. }
            | Channel::Wecom { id, .. }
            | Channel::Discord { id, .. }
            | Channel::Webhook { id, .. } => *id,
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Channel::Telegram { .. } => "telegram",
            Channel::Bark { .. } => "bark",
            Channel::Feishu { .. } => "feishu",
            Channel::Dingtalk { .. } => "dingtalk",
            Channel::Wecom { .. } => "wecom",
            Channel::Discord { .. } => "discord",
            Channel::Webhook { .. } => "webhook",
        }
    }

    fn name(&self) -> &str {
        match self {
            Channel::Telegram { label, .. }
            | Channel::Bark { label, .. }
            | Channel::Feishu { label, .. }
            | Channel::Dingtalk { label, .. }
            | Channel::Wecom { label, .. }
            | Channel::Discord { label, .. }
            | Channel::Webhook { label, .. } => label.as_str(),
        }
    }

    fn is_telegram(&self) -> bool {
        matches!(self, Channel::Telegram { .. })
    }
}

fn event_category(event: &str) -> &'static str {
    match event {
        "offline" | "online" | "push" | "push_ok" => "offline",
        "traffic" => "traffic",
        "expiry" | "renew" => "expiry",
        "cpu" | "cpu_ok" | "mem" | "mem_ok" | "disk" | "disk_ok" | "loss" | "loss_ok" => "load",
        "cert" | "domain" | "domain_ok" => "cert",
        "container" | "smart" | "oom" | "homelab" | "homelab_ok" => "hardware",
        "service" | "service_ok" => "service",
        "ssh" | "rbl" => "security",
        "digest" => "digest",
        "login" => "login",
        _ => "other",
    }
}

pub(crate) fn channel_matches(row: &NotifyChannelRow, note: &Note) -> bool {
    if !row.enabled {
        return false;
    }
    if note.event == "test" {
        return true;
    }
    if !row.events.trim().is_empty() {
        let cat = event_category(note.event);
        let base_ev = note.event.strip_suffix("_ok");
        let ok = row.events.split(',').map(str::trim).filter(|s| !s.is_empty()).any(|e| {
            e.eq_ignore_ascii_case(note.event)
                || e.eq_ignore_ascii_case(cat)
                || base_ev.is_some_and(|b| e.eq_ignore_ascii_case(b))
        });
        if !ok {
            return false;
        }
    }
    let allowed_groups: Vec<&str> =
        row.groups.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    if !allowed_groups.is_empty() && !note.node.is_empty() {
        let matched = note.groups.iter().any(|g| {
            !g.is_empty() && allowed_groups.iter().any(|ag| ag.eq_ignore_ascii_case(g))
        });
        if !matched {
            return false;
        }
    }
    true
}

fn channel_from_row(app: &App, row: &NotifyChannelRow) -> Option<Channel> {
    let id = row.id;
    let label = if row.name.trim().is_empty() {
        row.kind.clone()
    } else {
        row.name.clone()
    };
    match row.kind.as_str() {
        "telegram" => {
            if row.target.trim().is_empty() || row.secret.trim().is_empty() {
                return None;
            }
            Some(Channel::Telegram {
                id,
                label,
                token: row.secret.trim().to_owned(),
                chat: row.target.trim().to_owned(),
                text: template(app, "notify_telegram_text", DEFAULT_TEXT),
            })
        }
        "bark" => Some(Channel::Bark {
            id,
            label,
            url: row.target.trim().to_owned(),
            secret: row.secret.trim().to_owned(),
        }),
        "feishu" => Some(Channel::Feishu {
            id,
            label,
            url: row.target.trim().to_owned(),
            secret: row.secret.trim().to_owned(),
        }),
        "dingtalk" => Some(Channel::Dingtalk {
            id,
            label,
            url: row.target.trim().to_owned(),
            secret: row.secret.trim().to_owned(),
        }),
        "wecom" => Some(Channel::Wecom { id, label, url: row.target.trim().to_owned() }),
        "discord" => Some(Channel::Discord { id, label, url: row.target.trim().to_owned() }),
        "webhook" => Some(Channel::Webhook {
            id,
            label,
            url: row.target.trim().to_owned(),
            headers: row.secret.clone(),
            body: template(app, "notify_webhook_body", DEFAULT_BODY),
        }),
        _ => None,
    }
}

fn legacy_channels(app: &App) -> Vec<Channel> {
    let mut out = Vec::new();
    if let (Some(token), Some(chat)) =
        (setting(app, "notify_telegram_token"), setting(app, "notify_telegram_chat"))
    {
        out.push(Channel::Telegram {
            id: 0,
            label: "Telegram".into(),
            token,
            chat,
            text: template(app, "notify_telegram_text", DEFAULT_TEXT),
        });
    }
    if let Some(url) = setting(app, "notify_webhook_url") {
        let headers = app.db.get("notify_webhook_headers").unwrap_or_default();
        out.push(Channel::Webhook {
            id: 0,
            label: "Webhook".into(),
            url,
            headers,
            body: template(app, "notify_webhook_body", DEFAULT_BODY),
        });
    }
    out
}

fn has_any_channel(app: &App) -> bool {
    if !legacy_channels(app).is_empty() {
        return true;
    }
    if app.db.webpush_subs("admin").is_ok_and(|s| !s.is_empty()) {
        return true;
    }
    app.db
        .notify_channels()
        .is_ok_and(|rows| rows.iter().any(|r| r.enabled && channel_from_row(app, r).is_some()))
}

fn channels_for(app: &App, note: &Note) -> Vec<Channel> {
    let mut out = legacy_channels(app);
    if let Ok(rows) = app.db.notify_channels() {
        for row in rows {
            if channel_matches(&row, note) {
                if let Some(ch) = channel_from_row(app, &row) {
                    out.push(ch);
                }
            }
        }
    }
    out
}

pub(crate) fn feishu_sign(timestamp: i64, secret: &str) -> String {
    let string_to_sign = format!("{timestamp}\n{secret}");
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, string_to_sign.as_bytes());
    BASE64_STD.encode(ring::hmac::sign(&key, b"").as_ref())
}

pub(crate) fn dingtalk_signed_url(base_url: &str, timestamp_ms: i64, secret: &str) -> String {
    let string_to_sign = format!("{timestamp_ms}\n{secret}");
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let sig_b64 = BASE64_STD.encode(ring::hmac::sign(&key, string_to_sign.as_bytes()).as_ref());
    let encoded: String = sig_b64
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect();
    let sep = if base_url.contains('?') { '&' } else { '?' };
    format!("{base_url}{sep}timestamp={timestamp_ms}&sign={encoded}")
}

fn alert_colors(event: &str, title: &str) -> (&'static str, u32) {
    if title.starts_with("🟢") {
        return ("green", 0x10B981);
    }
    match event {
        "offline" | "container" | "smart" | "service" | "oom" | "homelab" | "ssh" | "rbl" | "domain"
        | "push" => ("red", 0xEF4444),
        "online" | "cpu_ok" | "mem_ok" | "disk_ok" | "loss_ok" | "service_ok" | "homelab_ok"
        | "domain_ok" | "push_ok" | "test" => ("green", 0x10B981),
        "traffic" | "expiry" | "cpu" | "mem" | "disk" | "loss" | "cert" => ("orange", 0xF59E0B),
        _ => ("blue", 0x3B82F6),
    }
}

/// Why a delivery failed, and whether another attempt could change that. A
/// refused credential or a malformed request fails identically every time, and
/// retrying it would hold the queue for 20 s per alert.
///
/// `reason` is the far end's own answer, for the log; `shown` is what the panel
/// says, composed here from the status rather than quoted from the answer.
struct Failure {
    retry: bool,
    http_code: i64,
    reason: String,
    shown: String,
}

/// The client alerts are sent with, separate from `App::http` because it must not
/// follow redirects. reqwest resends a POST answered with 301 or 302 as a GET
/// without its body, which the far end typically accepts: the panel would report
/// success while nothing arrives. A redirect to another host also withholds only
/// `Authorization` and cookies, so a credential header such as `X-Gotify-Key`
/// would follow it. Built on first use, so a hub without channels never
/// allocates it.
fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

async fn post(app: &App, channel: &Channel, note: &Note) -> Result<u16, Failure> {
    let site = site_name(app);
    let zone = app.db.hub_zone();
    let time_str = clock(note.time, zone.clone());
    let full_title = format!("[{site}] {}", note.title);
    let (feishu_tpl, discord_color) = alert_colors(note.event, &note.title);

    let request = match channel {
        // Plain text: under a parse mode Telegram rejects a message whose node
        // name happens to contain markup.
        Channel::Telegram { token, chat, text, .. } => client()
            .post(format!("https://api.telegram.org/bot{token}/sendMessage"))
            .json(&json!({"chat_id": chat, "text": render(text, note, &site, zone, false)})),
        Channel::Bark { url, secret, .. } => {
            let mut payload = json!({
                "title": full_title,
                "body": note.message,
                "group": "RustProbe",
                "sound": "minuet",
            });
            if !secret.is_empty() {
                payload["device_key"] = json!(secret);
            }
            client().post(url).json(&payload)
        }
        Channel::Feishu { url, secret, .. } => {
            let mut payload = json!({
                "msg_type": "interactive",
                "card": {
                    "header": {
                        "title": { "tag": "plain_text", "content": full_title },
                        "template": feishu_tpl,
                    },
                    "elements": [
                        {
                            "tag": "div",
                            "text": {
                                "tag": "lark_md",
                                "content": format!("{}\n\n🕒 {}", note.message, time_str),
                            }
                        }
                    ]
                }
            });
            if !secret.is_empty() {
                let ts = Utc::now().timestamp();
                payload["timestamp"] = json!(ts.to_string());
                payload["sign"] = json!(feishu_sign(ts, secret));
            }
            client().post(url).json(&payload)
        }
        Channel::Dingtalk { url, secret, .. } => {
            let target_url = if secret.is_empty() {
                url.clone()
            } else {
                dingtalk_signed_url(url, Utc::now().timestamp_millis(), secret)
            };
            let md_body = format!(
                "### {}\n\n{}\n\n> {}",
                full_title,
                note.message.replace('\n', "\n\n"),
                time_str
            );
            client().post(target_url).json(&json!({
                "msgtype": "markdown",
                "markdown": {
                    "title": full_title,
                    "text": md_body,
                }
            }))
        }
        Channel::Wecom { url, .. } => {
            let content = format!(
                "**{}**\n{}\n> <font color=\"comment\">{}</font>",
                full_title, note.message, time_str
            );
            client().post(url).json(&json!({
                "msgtype": "markdown",
                "markdown": { "content": content }
            }))
        }
        Channel::Discord { url, .. } => client().post(url).json(&json!({
            "embeds": [
                {
                    "title": full_title,
                    "description": note.message,
                    "color": discord_color,
                    "footer": { "text": format!("RustProbe · {}", time_str) }
                }
            ]
        })),
        Channel::Webhook { url, headers, body, .. } => {
            // `insert` into one map: `RequestBuilder::header` and `HeaderMap::extend`
            // both append, which would send a configured Content-Type alongside the
            // default instead of in its place.
            let mut map = HeaderMap::new();
            map.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            let headers = parse_headers(headers).map_err(|reason| Failure {
                retry: false,
                http_code: 0,
                shown: reason.clone(),
                reason,
            })?;
            for (name, value) in headers {
                map.insert(name, value);
            }
            client().post(url).headers(map).body(render(body, note, &site, zone, true))
        }
    };
    // The URL is stripped from the error: Telegram's carries the bot token and a
    // webhook's is often the credential, and the error reaches both the journal
    // and the panel.
    let mut response = request.send().await.map_err(|e| Failure {
        retry: true,
        http_code: 0,
        shown: if e.is_timeout() { "请求超时" } else { "连不上对方服务器" }.into(),
        reason: format!("{:#}", anyhow::Error::from(e.without_url())),
    })?;
    let status = response.status();
    let code = status.as_u16();
    let head = response.chunk().await.ok().flatten().unwrap_or_default();
    if status.is_success() {
        // Feishu (`code != 0`) and DingTalk / WeCom (`errcode != 0`) return HTTP 200
        // even when signature verification or token lookup fails.
        if matches!(channel, Channel::Feishu { .. } | Channel::Dingtalk { .. } | Channel::Wecom { .. }) {
            if let Ok(resp_json) = serde_json::from_slice::<Value>(&head) {
                let err_code = resp_json
                    .get("code")
                    .and_then(Value::as_i64)
                    .or_else(|| resp_json.get("errcode").and_then(Value::as_i64))
                    .unwrap_or(0);
                if err_code != 0 {
                    let detail = resp_json
                        .get("msg")
                        .or_else(|| resp_json.get("errmsg"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown error");
                    return Err(Failure {
                        retry: false,
                        http_code: i64::from(code),
                        shown: format!("机器人接口返回错误码 {err_code}，请检查 Webhook 地址或加签密钥"),
                        reason: format!("errcode {err_code}: {detail}"),
                    });
                }
            }
        }
        return Ok(code);
    }
    let why = match (channel.is_telegram(), code) {
        (_, 300..=399) => "地址发生了跳转，请填写跳转后的地址",
        (true, 401 | 404) => "Bot Token 不对",
        (true, 400) => "Chat ID 不对，或者 bot 还没有加入这个会话",
        (true, 403) => "bot 被这个会话移除或屏蔽了",
        (_, 401 | 403) => "对方拒绝了鉴权，检查 URL 或请求头里的凭据",
        (_, 404) => "地址不存在，检查 URL",
        (_, 429) => "发送太频繁，被对方限流",
        (_, 500..) => "对方服务器出错",
        _ => "对方拒收了这条消息，检查请求体格式",
    };
    Err(Failure {
        retry: status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS,
        http_code: i64::from(code),
        shown: format!("{why}（HTTP {code}）"),
        reason: format!(
            "{status}: {}",
            String::from_utf8_lossy(&head).chars().take(300).collect::<String>().trim()
        ),
    })
}

fn record_delivery(app: &App, channel: &Channel, note: &Note, outcome: &Result<u16, Failure>) {
    let (status, http_code, error_msg) = match outcome {
        Ok(code) => ("ok", i64::from(*code), ""),
        Err(f) => ("failed", f.http_code, f.shown.as_str()),
    };
    let entry = AlertLogInput {
        event: note.event,
        node_name: &note.node,
        channel_id: channel.id(),
        channel_name: channel.name(),
        channel_kind: channel.kind(),
        title: &note.title,
        message: &note.message,
        status,
        http_code,
        error_msg,
    };
    if let Err(e) = run_blocking_db(|| app.db.insert_alert_log(&entry)) {
        warn!("recording alert_log failed: {e:#}");
    }
}

/// Queues an alert without waiting, so that sign-in and housekeeping never
/// stall behind a slow channel.
pub fn send(app: &App, mut note: Note) {
    note.time = Utc::now().timestamp();
    if let Err(mpsc::error::TrySendError::Full(note)) = app.notes.try_send(note) {
        warn!("notification queue is full; dropped {:?}", note.title);
    }
}

/// Convenience helper queuing a structured single-target alert.
pub fn emit(app: &App, event: &'static str, node: &str, group: &str, title: String, message: String) {
    let mut groups = Vec::new();
    if !group.trim().is_empty() {
        groups.push(group.trim().to_owned());
    }
    send(
        app,
        Note {
            event,
            node: node.to_owned(),
            groups,
            title,
            message,
            time: Utc::now().timestamp(),
        },
    );
}

/// Delivers queued alerts one at a time, each channel retried independently.
///
/// At most once: an alert that exhausts its attempts is dropped, and the state
/// that produced it (`down_since`, the traffic step, the digest date) already
/// records it as sent, so it is not raised again.
pub async fn deliver(app: Shared, mut inbox: mpsc::Receiver<Note>) {
    static CHANNEL_HTTP: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
    static DELIVERY_INFLIGHT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(64);
    let (push, mut pushes) = mpsc::channel::<(String, String)>(64);
    let push_app = app.clone();
    tokio::spawn(async move {
        while let Some((title, body)) = pushes.recv().await {
            let _ = crate::webpush::broadcast_scope(&push_app, "admin", &title, &body, "/admin").await;
        }
    });
    while let Some(note) = inbox.recv().await {
        let note = std::sync::Arc::new(note);
        let site = site_name(&app);
        let push_title = format!("[{site}] {}", note.title);
        if push.try_send((push_title, note.message.clone())).is_err() {
            warn!("Web Push queue is full; dropped an administrator notification");
        }
        for channel in channels_for(&app, &note) {
            let Ok(inflight) = DELIVERY_INFLIGHT.try_acquire() else {
                warn!("{} alert {:?} dropped: delivery concurrency limit reached", channel.name(), note.title);
                let dropped = Err(Failure {
                    retry: false,
                    http_code: 0,
                    reason: "delivery concurrency limit reached".to_owned(),
                    shown: "告警并发队列已满，已丢弃（可在告警日志中手动重试）".to_owned(),
                });
                record_delivery(&app, &channel, &note, &dropped);
                continue;
            };
            let app = app.clone();
            let note = note.clone();
            tokio::spawn(async move {
                let _inflight = inflight;
                for attempt in 1..=ATTEMPTS {
                    // Hold an HTTP permit only during the network request, never across retry sleep.
                    let res = {
                        let Ok(_http_permit) = CHANNEL_HTTP.acquire().await else { return };
                        post(&app, &channel, &note).await
                    };
                    match &res {
                        Ok(_) => {
                            record_delivery(&app, &channel, &note, &res);
                            break;
                        }
                        Err(f) if !f.retry || attempt == ATTEMPTS => {
                            warn!("{} alert {:?} not delivered: {}", channel.name(), note.title, f.reason);
                            record_delivery(&app, &channel, &note, &res);
                            break;
                        }
                        Err(f) => {
                            debug!(
                                "{} alert {:?}, attempt {attempt}: {}",
                                channel.name(),
                                note.title,
                                f.reason
                            );
                            tokio::time::sleep(RETRY).await;
                        }
                    }
                }
            });
        }
    }
}

/// Fans out a public status-page incident update to subscribed visitor webhooks
/// and `<slug>` Web Push subscribers.
pub fn fanout_incident(
    app: Shared,
    page_slug: String,
    title: String,
    status: String,
    severity: String,
    body: String,
) {
    static INCIDENT_WEBHOOK_DELIVERY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
    const FANOUT_PARALLELISM: usize = 16;
    const WEBHOOK_TIMEOUT: Duration = Duration::from_secs(10);

    tokio::spawn(async move {
        let slug_filter = if page_slug.is_empty() { None } else { Some(page_slug.as_str()) };
        if let Ok(subs) = app.db.status_subscribers(slug_filter) {
            if let Ok(client) = crate::egress::public_client() {
                let payload = std::sync::Arc::new(json!({
                    "event": "incident",
                    "page_slug": page_slug,
                    "title": title,
                    "status": status,
                    "severity": severity,
                    "body": body,
                    "ts": Utc::now().timestamp(),
                }));
                let mut remaining = subs
                    .into_iter()
                    .filter(|sub| sub.kind == "webhook")
                    .filter_map(|sub| crate::egress::public_https_url(&sub.target))
                    .take(crate::db::Db::MAX_STATUS_SUBSCRIBERS_GLOBAL as usize);
                let mut running = tokio::task::JoinSet::new();
                loop {
                    while running.len() < FANOUT_PARALLELISM {
                        let Some(url) = remaining.next() else { break };
                        let payload = payload.clone();
                        running.spawn(async move {
                            let Ok(_permit) = INCIDENT_WEBHOOK_DELIVERY.acquire().await else { return };
                            let _ = tokio::time::timeout(
                                WEBHOOK_TIMEOUT,
                                client.post(url).json(payload.as_ref()).send(),
                            )
                            .await;
                        });
                    }
                    if running.join_next().await.is_none() {
                        break;
                    }
                }
            }
        }
        if !page_slug.is_empty() {
            let url = format!("/s/{page_slug}");
            let summary = if body.is_empty() {
                format!("[{status}] {title}")
            } else {
                format!("[{status}] {body}")
            };
            let scope = format!("status:{page_slug}");
            let _ = crate::webpush::broadcast_scope(&app, &scope, &title, &summary, &url).await;
        }
    });
}

/// Evaluates passive push monitors (`push_monitor`) every 15 seconds and emits
/// `"push"` alerts when a cron/service misses `interval_secs + grace_secs`.
pub fn sweep_push_monitors(app: &App, now: i64) {
    let Ok(monitors) = app.db.push_monitors(false) else { return };
    let push_alerts_on = app.db.get("notify_push").as_deref() != Some("off");
    for m in monitors {
        let budget = m.interval_secs.max(15).saturating_add(m.grace_secs.max(5));
        let anchor = if m.last_push_at > 0 { m.last_push_at } else { m.created_at };
        if anchor <= 0 || m.down_since > 0 {
            continue;
        }
        if now.saturating_sub(anchor) > budget {
            let transitioned = app
                .db
                .set_push_monitor_down(m.id, m.last_push_at, now, "down")
                .unwrap_or(false);
            if transitioned && m.notify && push_alerts_on {
                let overdue = now.saturating_sub(anchor);
                emit(
                    app,
                    "push",
                    &m.name,
                    &m.group_name,
                    format!("🔴 被动心跳超时：{}", m.name),
                    format!(
                        "监控项「{}」已超过 {} 秒未上报心跳（期望周期 {}s + 宽限 {}s）",
                        m.name, overdue, m.interval_secs, m.grace_secs
                    ),
                );
            }
        }
    }
}

/// `POST /api/notify/test`: one alert through every configured channel, past the
/// queue and its retries, so each channel's own error reaches the panel.
pub async fn test(_: Admin, State(app): State<Shared>) -> Response {
    let note = Note {
        event: "test",
        title: "✅ 测试通知".into(),
        message: "收到这条说明通知渠道可用".into(),
        time: Utc::now().timestamp(),
        ..Default::default()
    };
    let channels = channels_for(&app, &note);
    if channels.is_empty() {
        return answer(StatusCode::BAD_REQUEST, "还没有配置通知渠道");
    }
    let mut failed = Vec::new();
    for channel in &channels {
        let res = post(&app, channel, &note).await;
        record_delivery(&app, channel, &note, &res);
        if let Err(f) = res {
            warn!("{} test alert not delivered: {}", channel.name(), f.reason);
            failed.push(format!("{}：{}", channel.name(), f.shown));
        }
    }
    if failed.is_empty() {
        Json(json!({"sent": channels.iter().map(Channel::name).collect::<Vec<_>>()})).into_response()
    } else {
        answer(StatusCode::BAD_GATEWAY, failed.join("；"))
    }
}

// ---- Named Notification Channels CRUD (`/api/notify-channels`) ----

const CHANNEL_KINDS: [&str; 7] =
    ["telegram", "bark", "feishu", "dingtalk", "wecom", "discord", "webhook"];

#[derive(Deserialize)]
pub struct ChannelWriteBody {
    pub name: String,
    pub kind: String,
    pub target: String,
    #[serde(default)]
    pub secret: String,
    #[serde(default)]
    pub clear_secret: bool,
    #[serde(default)]
    pub groups: String,
    #[serde(default)]
    pub events: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

fn default_enabled() -> bool {
    true
}

fn validate_channel(body: &ChannelWriteBody, has_existing_secret: bool) -> Result<NotifyChannelInput, &'static str> {
    let name = crate::db::reported_text(body.name.trim(), 64);
    if name.is_empty() {
        return Err("通知通道名称不能为空");
    }
    let kind = body.kind.trim().to_ascii_lowercase();
    if !CHANNEL_KINDS.contains(&kind.as_str()) {
        return Err("不支持的通知通道类型");
    }
    let target = body.target.trim().to_owned();
    if target.is_empty() {
        return Err("通知目标地址或 Chat ID 不能为空");
    }
    let secret = body.secret.trim().to_owned();
    if kind == "telegram" {
        if setting_error("notify_telegram_chat", &target).is_some() {
            return Err("Telegram Chat ID 要填数字 ID 或 @用户名");
        }
        let will_have_secret = !secret.is_empty() || (has_existing_secret && !body.clear_secret);
        if !will_have_secret {
            return Err("Telegram 通道必须填写 Bot Token");
        }
        if !secret.is_empty() && setting_error("notify_telegram_token", &secret).is_some() {
            return Err("Telegram Bot Token 的格式应为 123456:ABC-DEF");
        }
    } else {
        let valid_url =
            reqwest::Url::parse(&target).is_ok_and(|u| matches!(u.scheme(), "http" | "https"));
        if !valid_url {
            return Err("通知目标 URL 必须以 http:// 或 https:// 开头");
        }
        if kind == "webhook" && !secret.is_empty() && parse_headers(&secret).is_err() {
            return Err("Webhook 请求头每行要写成「名称: 值」");
        }
    }
    let groups = crate::db::reported_text(body.groups.trim(), 512);
    let events = crate::db::reported_text(body.events.trim(), 256);
    Ok(NotifyChannelInput {
        name,
        kind,
        target,
        secret: body.secret.clone(),
        clear_secret: body.clear_secret,
        groups,
        events,
        enabled: body.enabled,
    })
}

fn channel_view(row: &NotifyChannelRow) -> Value {
    json!({
        "id": row.id,
        "name": row.name,
        "kind": row.kind,
        "target": row.target,
        "secret_set": !row.secret.is_empty(),
        "groups": row.groups,
        "events": row.events,
        "enabled": row.enabled,
        "created_at": row.created_at,
    })
}

pub async fn list_channels(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.notify_channels() {
        Ok(rows) => {
            let views: Vec<Value> = rows.iter().map(channel_view).collect();
            Json(json!({ "channels": views })).into_response()
        }
        Err(e) => fail(e),
    }
}

pub async fn create_channel(
    _: Admin,
    State(app): State<Shared>,
    Json(body): Json<ChannelWriteBody>,
) -> Response {
    let input = match validate_channel(&body, false) {
        Ok(v) => v,
        Err(msg) => return answer(StatusCode::BAD_REQUEST, msg),
    };
    match app.db.create_notify_channel(&input) {
        Ok(id) => Json(json!({ "id": id })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn update_channel(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    Json(body): Json<ChannelWriteBody>,
) -> Response {
    let existing = match app.db.notify_channel(id) {
        Ok(Some(r)) => r,
        Ok(None) => return answer(StatusCode::NOT_FOUND, "通知通道不存在"),
        Err(e) => return fail(e),
    };
    let input = match validate_channel(&body, !existing.secret.is_empty()) {
        Ok(v) => v,
        Err(msg) => return answer(StatusCode::BAD_REQUEST, msg),
    };
    match app.db.update_notify_channel(id, &input) {
        Ok(true) => Json(json!({ "ok": true, "id": id })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "通知通道不存在"),
        Err(e) => fail(e),
    }
}

pub async fn delete_channel(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    match app.db.delete_notify_channel(id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "通知通道不存在"),
        Err(e) => fail(e),
    }
}

pub async fn test_channel(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    let row = match app.db.notify_channel(id) {
        Ok(Some(r)) => r,
        Ok(None) => return answer(StatusCode::NOT_FOUND, "通知通道不存在"),
        Err(e) => return fail(e),
    };
    let Some(channel) = channel_from_row(&app, &row) else {
        return answer(StatusCode::BAD_REQUEST, "该通知通道配置不完整");
    };
    let note = Note {
        event: "test",
        title: "✅ 测试通知".into(),
        message: format!("通道「{}」连接正常", row.name),
        time: Utc::now().timestamp(),
        ..Default::default()
    };
    let res = post(&app, &channel, &note).await;
    record_delivery(&app, &channel, &note, &res);
    match res {
        Ok(_) => Json(json!({ "ok": true, "sent": [channel.name()] })).into_response(),
        Err(f) => {
            warn!("{} test alert not delivered: {}", channel.name(), f.reason);
            answer(StatusCode::BAD_GATEWAY, format!("{}：{}", channel.name(), f.shown))
        }
    }
}

fn known_event(raw: &str) -> &'static str {
    match raw {
        "offline" => "offline",
        "online" => "online",
        "traffic" => "traffic",
        "expiry" => "expiry",
        "renew" => "renew",
        "cpu" => "cpu",
        "cpu_ok" => "cpu_ok",
        "mem" => "mem",
        "mem_ok" => "mem_ok",
        "disk" => "disk",
        "disk_ok" => "disk_ok",
        "loss" => "loss",
        "loss_ok" => "loss_ok",
        "cert" => "cert",
        "container" => "container",
        "smart" => "smart",
        "service" => "service",
        "service_ok" => "service_ok",
        "oom" => "oom",
        "ssh" => "ssh",
        "rbl" => "rbl",
        "homelab" => "homelab",
        "homelab_ok" => "homelab_ok",
        "domain" => "domain",
        "domain_ok" => "domain_ok",
        "push" => "push",
        "push_ok" => "push_ok",
        "digest" => "digest",
        "login" => "login",
        "test" => "test",
        _ => "retry",
    }
}

fn run_blocking_db<R>(f: impl FnOnce() -> R) -> R {
    match tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor()) {
        Ok(tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(f),
        _ => f(),
    }
}

pub async fn list_logs(_: Admin, State(app): State<Shared>) -> Response {
    match run_blocking_db(|| app.db.alert_logs(500)) {
        Ok(logs) => Json(json!({ "logs": logs })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn clear_logs(_: Admin, State(app): State<Shared>) -> Response {
    match run_blocking_db(|| app.db.clear_alert_logs()) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn retry_log(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
) -> Response {
    let log = match run_blocking_db(|| app.db.alert_log(id)) {
        Ok(Some(l)) => l,
        Ok(None) => return answer(StatusCode::NOT_FOUND, "告警记录不存在"),
        Err(e) => return fail(e),
    };
    let note = Note {
        event: known_event(&log.event),
        node: log.node_name,
        groups: Vec::new(),
        title: log.title,
        message: log.message,
        time: Utc::now().timestamp(),
    };
    let target_channels: Vec<Channel> = if log.channel_id > 0 {
        match run_blocking_db(|| app.db.notify_channel(log.channel_id)) {
            Ok(Some(row)) => channel_from_row(&app, &row).into_iter().collect(),
            Ok(None) => return answer(StatusCode::BAD_REQUEST, "原通知通道已被删除"),
            Err(e) => return fail(e),
        }
    } else {
        let mut legacy: Vec<Channel> = legacy_channels(&app)
            .into_iter()
            .filter(|ch| ch.kind() == log.channel_kind)
            .collect();
        if legacy.is_empty() {
            legacy = channels_for(&app, &note);
        }
        legacy
    };
    if target_channels.is_empty() {
        return answer(StatusCode::BAD_REQUEST, "没有找到可重试的通知渠道");
    }
    let mut failed = Vec::new();
    for channel in &target_channels {
        let res = post(&app, channel, &note).await;
        record_delivery(&app, channel, &note, &res);
        if let Err(f) = res {
            failed.push(format!("{}：{}", channel.name(), f.shown));
        }
    }
    if failed.is_empty() {
        Json(json!({ "ok": true })).into_response()
    } else {
        answer(StatusCode::BAD_GATEWAY, failed.join("；"))
    }
}

/// Whether sign-ins are announced: unless switched off, so a hub that never
/// saved the switch announces them. One rule for the panel's readback and for
/// sending.
fn login_alerts(app: &App) -> bool {
    app.db.get("notify_login").as_deref() != Some("off")
}

fn container_alerts(app: &App) -> bool {
    app.db.get("notify_container").as_deref() == Some("on")
}

fn smart_alerts(app: &App) -> bool {
    app.db.get("notify_smart").as_deref() != Some("off")
}

fn service_alerts(app: &App) -> bool {
    app.db.get("notify_service").as_deref() != Some("off")
}

fn oom_alerts(app: &App) -> bool {
    app.db.get("notify_oom").as_deref() != Some("off")
}

fn ssh_alerts(app: &App) -> bool {
    app.db.get("notify_ssh").as_deref() != Some("off")
}

fn homelab_alerts(app: &App) -> bool {
    app.db.get("notify_homelab").as_deref() != Some("off")
}

pub fn signed_in(app: &App, how: &str, ip: IpAddr) {
    if login_alerts(app) {
        let message = format!("{how} · 来自 {ip}");
        send(app, Note { event: "login", title: "🔑 面板登录".into(), message, ..Default::default() });
    }
}

/// Expiry dates that housekeeping rolled forward, as `(name, "old → new")`.
pub fn renewed(app: &App, items: Vec<(&str, String)>) {
    if number(app, "notify_expiry") > 0 {
        if let Some(note) = batch("renew", "🔁", "已自动续期", items) {
            send(app, note);
        }
    }
}

/// Once a day from 09:00 in the hub's zone, the nodes expiring within the
/// configured window, each counted on its own billing calendar as `expires_in`
/// is. The date is stored once sent, so a restart does not repeat it, and not
/// while no channel is configured, so one configured later that day still
/// receives the digest.
pub fn expiry_digest(app: &App, now: DateTime<impl TimeZone>) -> Result<Option<Note>> {
    let now = now.with_timezone(&Utc);
    let days = number(app, "notify_expiry");
    let hub = app.db.hub_zone();
    let local = hub.local(now);
    let today = local.date_naive();
    if days == 0
        || local.hour() < 9
        || app.db.get("notify_expiry_sent") == Some(today.to_string())
        || !has_any_channel(app)
    {
        return Ok(None);
    }
    let allowed_groups = parse_notify_groups(app);
    let mut soon: Vec<(NaiveDate, i64, String, String)> = app
        .db
        .nodes()?
        .into_iter()
        .filter(|n| alert_group_allowed(&allowed_groups, &n.group))
        .filter_map(|n| {
            let date = n.expires_at.as_deref()?.parse::<NaiveDate>().ok()?;
            let left = (date - Zone::billing(&n.billing_timezone, &hub).date(now)).num_days();
            (0..=days).contains(&left).then_some((date, left, n.name, n.group))
        })
        .collect();
    soon.sort();
    app.db.set("notify_expiry_sent", &today.to_string())?;
    let items = soon
        .iter()
        .map(|(date, left, name, group)| {
            let left = match *left {
                0 => "今天到期".into(),
                d => format!("还剩 {d} 天"),
            };
            (name.as_str(), group.as_str(), format!("{date} {left}"))
        })
        .collect();
    Ok(batch_grouped("expiry", "⏳", "即将到期", items))
}

/// Internal setting key holding the calendar date on which the scheduled fleet
/// digest was last queued.
pub(crate) const DIGEST_SENT: &str = "notify_digest_sent";

fn monthly_cost_equiv(price: f64, cycle: &str) -> f64 {
    match cycle.trim().to_ascii_lowercase().as_str() {
        "quarterly" => price / 3.0,
        "semiannually" | "semi-annual" | "half-yearly" => price / 6.0,
        "annually" | "yearly" => price / 12.0,
        "biennially" => price / 24.0,
        "triennially" => price / 36.0,
        _ => price,
    }
}

pub fn build_fleet_digest(app: &App, now: DateTime<Utc>) -> Result<Note> {
    let nodes = app.db.nodes()?;
    let traffic = app.db.all_traffic();
    let hub = app.db.hub_zone();
    let sla = app.db.sla_summary(now, &hub).unwrap_or_default();
    let online_ids: HashSet<i64> = app
        .agents
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .keys()
        .copied()
        .collect();

    let total_nodes = nodes.len();
    let online_nodes = nodes.iter().filter(|n| online_ids.contains(&n.id)).count();
    let offline_nodes = total_nodes.saturating_sub(online_nodes);

    let sla_vals: Vec<f64> = nodes
        .iter()
        .filter_map(|n| sla.get(&n.id).and_then(|(pct, _)| *pct))
        .collect();
    let sla_line = if sla_vals.is_empty() {
        "近 30 天可用率：暂无足够历史数据".to_owned()
    } else {
        let mean = sla_vals.iter().sum::<f64>() / sla_vals.len() as f64;
        format!("近 30 天平均 SLA：{mean:.2}%")
    };

    let mut period_bytes: i128 = 0;
    for t in traffic.values() {
        period_bytes += i128::from(t.month_rx.max(0)) + i128::from(t.month_tx.max(0));
    }
    let period_gb = period_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    let traffic_str = if period_gb >= 1024.0 {
        format!("{:.2} TiB", period_gb / 1024.0)
    } else {
        format!("{period_gb:.2} GiB")
    };

    let mut costs: BTreeMap<String, f64> = BTreeMap::new();
    for n in &nodes {
        if n.price > 0.0 && n.price.is_finite() {
            let cur = if n.currency.trim().is_empty() {
                "USD".to_owned()
            } else {
                n.currency.trim().to_ascii_uppercase()
            };
            *costs.entry(cur).or_insert(0.0) += monthly_cost_equiv(n.price, &n.billing_cycle);
        }
    }
    let cost_line = if costs.is_empty() {
        "折算月度成本：未配置账单".to_owned()
    } else {
        let parts: Vec<String> = costs.into_iter().map(|(c, v)| format!("{c} {v:.2}")).collect();
        format!("折算月度成本：{}", parts.join(" / "))
    };

    let soon_count = nodes
        .iter()
        .filter(|n| {
            n.expires_at
                .as_deref()
                .and_then(|s| s.parse::<NaiveDate>().ok())
                .is_some_and(|date| {
                    let left = (date - Zone::billing(&n.billing_timezone, &hub).date(now)).num_days();
                    (0..=14).contains(&left)
                })
        })
        .count();

    let message = format!(
        "节点概览：共 {total_nodes} 台（在线 {online_nodes} · 离线 {offline_nodes}）\n{sla_line}\n本期累计流量：{traffic_str}\n{cost_line}\n14 天内到期：{soon_count} 台"
    );
    Ok(Note {
        event: "digest",
        title: "📊 舰队运行与成本简报".into(),
        message,
        time: now.timestamp(),
        ..Default::default()
    })
}

/// Scheduled daily or weekly (Monday) fleet & cost digest at `digest_hour` in
/// the hub's timezone.
pub fn fleet_digest(app: &App, now: DateTime<impl TimeZone>) -> Result<Option<Note>> {
    let now = now.with_timezone(&Utc);
    let schedule = app.db.get("digest_schedule").unwrap_or_default();
    if !matches!(schedule.as_str(), "daily" | "weekly") {
        return Ok(None);
    }
    let hour = number(app, "digest_hour") as u32;
    let local = app.db.hub_zone().local(now);
    let today = local.date_naive();
    if local.hour() < hour {
        return Ok(None);
    }
    if schedule == "weekly" && today.weekday() != chrono::Weekday::Mon {
        return Ok(None);
    }
    let today_str = today.to_string();
    if app.db.get(DIGEST_SENT).as_deref() == Some(today_str.as_str()) || !has_any_channel(app) {
        return Ok(None);
    }
    let note = build_fleet_digest(app, now)?;
    app.db.set(DIGEST_SENT, &today_str)?;
    Ok(Some(note))
}

/// `POST /api/notify/digest-test`: builds and dispatches a live fleet digest
/// immediately to verify templates and channel routing.
pub async fn digest_test(_: Admin, State(app): State<Shared>) -> Response {
    let note = match run_blocking_db(|| build_fleet_digest(&app, Utc::now())) {
        Ok(n) => n,
        Err(e) => return fail(e),
    };
    let mut channels = channels_for(&app, &note);
    if channels.is_empty() {
        // Fallback to any enabled channel if none explicitly listed "digest".
        let probe_test = Note { event: "test", ..note.clone() };
        channels = channels_for(&app, &probe_test);
    }
    if channels.is_empty() {
        return answer(StatusCode::BAD_REQUEST, "还没有配置通知渠道");
    }
    let mut failed = Vec::new();
    for channel in &channels {
        let res = post(&app, channel, &note).await;
        record_delivery(&app, channel, &note, &res);
        if let Err(f) = res {
            warn!("{} digest test not delivered: {}", channel.name(), f.reason);
            failed.push(format!("{}：{}", channel.name(), f.shown));
        }
    }
    if failed.is_empty() {
        Json(json!({ "ok": true })).into_response()
    } else {
        answer(StatusCode::BAD_GATEWAY, failed.join("；"))
    }
}

/// One alert for any number of nodes: a list in the message, the names in
/// `node`. `None` when there is nothing to say.
fn batch(event: &'static str, mark: &str, what: &str, items: Vec<(&str, String)>) -> Option<Note> {
    let grouped = items.into_iter().map(|(name, detail)| (name, "", detail)).collect();
    batch_grouped(event, mark, what, grouped)
}

fn batch_grouped(
    event: &'static str,
    mark: &str,
    what: &str,
    items: Vec<(&str, &str, String)>,
) -> Option<Note> {
    let (title, message) = match items.as_slice() {
        [] => return None,
        [(name, _, detail)] => (format!("{mark} {name} {what}"), detail.clone()),
        _ => {
            let mut lines: Vec<String> =
                items.iter().take(LISTED).map(|(name, _, detail)| format!("{name} · {detail}")).collect();
            if items.len() > LISTED {
                lines.push(format!("……另外 {} 台", items.len() - LISTED));
            }
            (format!("{mark} {} 台节点{what}", items.len()), lines.join("\n"))
        }
    };
    let node = items.iter().map(|(name, _, _)| *name).collect::<Vec<_>>().join(", ");
    let mut groups = Vec::new();
    for (_, g, _) in &items {
        if !g.is_empty() && !groups.iter().any(|existing: &String| existing == g) {
            groups.push((*g).to_owned());
        }
    }
    Some(Note { event, node, groups, title, message, ..Default::default() })
}

/// Per node, the billing period and the traffic step last announced in it, as
/// JSON, so that a step crossed while the hub was stopped is announced on its
/// return and one announced before is not repeated. Read every sweep rather
/// than held in memory, so a restored database brings its own. Outside
/// `notify_`, whose keys the panel reads and writes.
pub(crate) const TRAFFIC_ALERTED: &str = "traffic_alerted";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum MetricKind {
    Cpu,
    Mem,
    Disk,
    Loss,
}

#[derive(Debug, Default, Clone)]
struct ThresholdState {
    consecutive: u8,
    alerting: bool,
}

impl ThresholdState {
    /// Feeds one sample `pct` against `threshold` (`1..=100`). Returns `Some(true)`
    /// when crossing into alert after `required_sweeps` consecutive samples,
    /// `Some(false)` when recovering below the deadband, or `None` otherwise.
    fn step(&mut self, pct: f64, threshold: i64, required_sweeps: u8) -> Option<bool> {
        let req = required_sweeps.max(1);
        if self.alerting {
            let clear_below = if threshold > HYSTERESIS_DEADBAND {
                (threshold - HYSTERESIS_DEADBAND) as f64
            } else {
                threshold as f64
            };
            if pct < clear_below {
                self.alerting = false;
                self.consecutive = 0;
                return Some(false);
            }
            None
        } else if pct >= threshold as f64 {
            self.consecutive = self.consecutive.saturating_add(1);
            if self.consecutive >= req {
                self.alerting = true;
                return Some(true);
            }
            None
        } else {
            self.consecutive = 0;
            None
        }
    }
}

fn alert_group_allowed(allowlist: &[String], group: &str) -> bool {
    if allowlist.is_empty() {
        return true;
    }
    let g = group.trim();
    !g.is_empty() && allowlist.iter().any(|allowed| allowed.eq_ignore_ascii_case(g))
}

fn parse_notify_groups(app: &App) -> Vec<String> {
    app.db
        .get("notify_groups")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(crate) fn group_allowed(app: &App, group: &str) -> bool {
    let allowlist = parse_notify_groups(app);
    alert_group_allowed(&allowlist, group)
}

fn debounce_sweeps(mins: i64) -> u8 {
    if mins <= 0 {
        HYSTERESIS_SWEEPS
    } else {
        let step_secs = SWEEP.as_secs().max(1) as i64;
        (((mins * 60) / step_secs).max(i64::from(HYSTERESIS_SWEEPS))).clamp(1, 60) as u8
    }
}

/// Sweep state that need not outlive the process, in the monotonic seconds
/// `sweep` is given as `steady`.
pub struct Watch {
    /// Per absent node, when a sweep first found it absent. Absence is measured
    /// from here rather than from `last_seen`, which an agent reporting every few
    /// minutes leaves minutes old: measured from that, a restart of such an agent
    /// caught by a single sweep would already be past the grace period. After a
    /// hub restart the first sweep finds every node absent, which also gives each
    /// agent the whole grace period to reconnect.
    absent: HashMap<i64, i64>,
    /// Per node, when it last returned from an absence longer than the grace
    /// period. Absences shorter than that, such as an agent restart, do not count.
    returned: HashMap<i64, i64>,
    /// Hysteresis state per `(node_id, MetricKind)` for CPU, memory, disk and packet loss.
    thresholds: HashMap<(i64, MetricKind), ThresholdState>,
    /// Last date (in hub zone) and expired-state announced per `ping_task.id` for SSL certs.
    cert_alerted: HashMap<i64, (NaiveDate, bool)>,
    /// Per `node_id`, container names currently in an alerted abnormal state.
    container_alerted: HashMap<i64, HashSet<String>>,
    /// Per `node_id`, S.M.A.R.T. device names currently in an alerted critical/worn state.
    smart_alerted: HashMap<i64, HashSet<String>>,
    /// Per `node_id`, watched service target identifiers currently alerted as down.
    service_down: HashMap<i64, HashSet<String>>,
    /// Per `node_id`, `(boot_id, last_oom_kills)` baseline for OOM increment detection.
    oom_seen: HashMap<i64, (String, u64)>,
    /// Per `node_id`, active Homelab UPS/ZFS abnormal identifiers (`ups`, `zfs:<pool>`).
    homelab_alerted: HashMap<i64, HashSet<String>>,
    /// Per `(node_id, scoped_key)`, last Unix second an abnormal alert fired (flap cooldown).
    item_cooldown: HashMap<(i64, String), i64>,
    /// The traffic section of a sweep, which fails apart from the rest of it.
    steps: Recurring,
}

impl Default for Watch {
    fn default() -> Self {
        Self {
            absent: HashMap::new(),
            returned: HashMap::new(),
            thresholds: HashMap::new(),
            cert_alerted: HashMap::new(),
            container_alerted: HashMap::new(),
            smart_alerted: HashMap::new(),
            service_down: HashMap::new(),
            oom_seen: HashMap::new(),
            homelab_alerted: HashMap::new(),
            item_cooldown: HashMap::new(),
            steps: Recurring::new("recording the traffic steps announced"),
        }
    }
}

pub async fn watch(app: Shared) {
    let mut watch = Watch::default();
    // A sweep that cannot read the database fails every 30 s until it can.
    let failures = Recurring::new("the notification sweep");
    let mut pace = Pace::new();
    loop {
        let steady = pace.next().await;
        let now = Utc::now().timestamp();
        // Synchronous database work, kept off the runtime threads like a report.
        match tokio::task::block_in_place(|| {
            sweep_push_monitors(&app, now);
            sweep(&app, &mut watch, now, steady)
        }) {
            Ok(notes) => {
                failures.succeeded();
                notes.into_iter().for_each(|note| send(&app, note));
            }
            Err(e) => {
                failures.failed(crate::db::error_code(&e), &e);
            }
        }
    }
}

/// The sweep schedule and the clock absences are timed on, which counts
/// `SWEEP` per sweep run rather than reading the time. A hub started before
/// NTP corrects a clock running hours fast, as an RTC kept in local time reads,
/// would otherwise date absences hours ahead and hold its offline alerts back
/// by the correction as well as the grace period. A stall, as a vacuum holding
/// the database for minutes, also keeps agents from reconnecting: timed by any
/// clock, a node away when the stall began would pass the grace period the
/// moment it ends and be announced offline seconds before it is back. Counted
/// in sweeps, a stall adds one sweep, so it delays a real offline alert by its
/// length, as a hub restart does.
///
/// Each sweep runs a whole `SWEEP` after the last one ended, not on a fixed
/// grid. A held-up sweep takes its online list on release, so a node lost
/// during the stall is first seen absent then; a sweep run sooner after it
/// would count `SWEEP` toward the grace period for less time than that.
struct Pace {
    sweeps: i64,
}

impl Pace {
    fn new() -> Self {
        Self { sweeps: 0 }
    }

    /// Waits for the next sweep and returns its time in seconds on the sweep
    /// clock. Sweeps lie exactly `SWEEP` apart on it, so a grace period of
    /// whole sweeps is never cut short by a rounded second.
    async fn next(&mut self) -> i64 {
        if self.sweeps > 0 {
            tokio::time::sleep(SWEEP).await;
        }
        let at = self.sweeps * SWEEP.as_secs() as i64;
        self.sweeps += 1;
        at
    }
}

/// One pass over every node. Nodes going offline, nodes returning and traffic
/// crossings are each gathered into one alert per pass. An outage on the hub's
/// side, which drops every agent within about 30 s, therefore produces one or
/// two alerts rather than one per node (two for 40 nodes in simulation), and the
/// rate stays below the 20 messages a minute that Telegram groups, DingTalk and
/// WeCom accept.
///
/// A return is announced only after an offline alert, whether or not the node
/// still has alerts enabled: brief disconnections within the grace period stay
/// silent in both directions. Nothing is recorded as announced while no channel
/// is configured, so configuring one afterwards still reports nodes already down
/// and traffic already past a step.
///
/// `now` is the wall clock, against which `last_seen` and `down_since` are
/// stamped; `steady` is monotonic seconds, on which [`Watch`] times absences.
fn sweep(app: &App, watch: &mut Watch, now: i64, steady: i64) -> Result<Vec<Note>> {
    let nodes = app.db.nodes()?;
    // A deleted node's id is never issued again (`db::next_id`); this only
    // keeps the maps from growing with deleted nodes.
    let ids: HashSet<i64> = nodes.iter().map(|n| n.id).collect();
    watch.absent.retain(|id, _| ids.contains(id));
    watch.returned.retain(|id, _| ids.contains(id));
    watch.thresholds.retain(|(id, _), _| ids.contains(id));
    watch.container_alerted.retain(|id, _| ids.contains(id));
    watch.smart_alerted.retain(|id, _| ids.contains(id));
    watch.service_down.retain(|id, _| ids.contains(id));
    watch.oom_seen.retain(|id, _| ids.contains(id));
    watch.homelab_alerted.retain(|id, _| ids.contains(id));
    watch
        .item_cooldown
        .retain(|(id, _), at| ids.contains(id) && now >= *at && now - *at < ITEM_ALERT_COOLDOWN);
    let grace = number(app, "notify_grace") * 60;
    let armed = has_any_channel(app);
    let allowed_groups = parse_notify_groups(app);
    // Taken after the reads above, which a vacuum can hold for minutes: a list
    // taken before them would announce as back a node that dropped meanwhile.
    let live_reports: HashMap<i64, Option<crate::agent_ws::Report>> = app
        .agents
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .map(|(&id, a)| (id, a.metrics.clone()))
        .collect();
    let online: HashSet<i64> = live_reports.keys().copied().collect();
    let (mut down, mut up) = (Vec::new(), Vec::new());
    for node in &nodes {
        let muted = node.mute_until > now;
        let in_group = alert_group_allowed(&allowed_groups, &node.group);
        if online.contains(&node.id) {
            if watch.absent.remove(&node.id).is_some_and(|since| steady - since >= grace) {
                watch.returned.insert(node.id, steady);
            }
            if node.down_since > 0 {
                app.db.set_down_since(node.id, 0)?;
                if !muted && in_group {
                    up.push((
                        node.name.as_str(),
                        node.group.as_str(),
                        format!("离线 {}", span(now - node.down_since)),
                    ));
                }
            }
            continue;
        }
        // Planned maintenance window: suppress offline tracking and alerts.
        if muted || !in_group {
            watch.absent.remove(&node.id);
            continue;
        }
        // A node that has never reported cannot be announced, and tracking its
        // absence would count its first connection as a return from an outage.
        if node.last_seen == 0 {
            continue;
        }
        let since = *watch.absent.entry(node.id).or_insert(steady);
        let flapping = watch.returned.get(&node.id).is_some_and(|back| since - back < FLAP_WINDOW);
        let wait = if flapping { FLAP_GRACE } else { grace };
        if armed && node.notify && node.down_since == 0 && steady - since >= wait {
            // A report stamped by a clock since corrected backwards would show
            // a time yet to come and make the outage read as none.
            let last = node.last_seen.min(now);
            app.db.set_down_since(node.id, last)?;
            down.push((
                node.name.as_str(),
                node.group.as_str(),
                format!("最后上报 {}", clock(last, app.db.hub_zone())),
            ));
        }
    }
    let mut notes: Vec<Note> = [
        batch_grouped("offline", "🔴", "离线", down),
        batch_grouped("online", "🟢", "恢复在线", up),
    ]
    .into_iter()
    .flatten()
    .collect();

    let percent = number(app, "notify_traffic");
    let mut metered = Vec::new();
    let traffic = if percent > 0 && armed { app.db.all_traffic() } else { HashMap::new() };
    // A failed traffic read/save skips only traffic announcements so threshold,
    // container, service, OOM, and homelab alerts still run on every sweep.
    match app.db.lookup(TRAFFIC_ALERTED) {
        Err(e) => {
            watch.steps.failed(("read", crate::db::error_code(&e)), e.context("reading them"));
        }
        Ok(stored) => {
            // None when nothing was stored: a hub upgraded from a release that kept the
            // steps in memory, or a database restored from one, records the steps
            // already reached rather than announcing every one again. Ordered, so that
            // unchanged state serializes to unchanged text.
            let alerted: Option<BTreeMap<i64, (String, i64)>> =
                stored.as_deref().and_then(|s| serde_json::from_str(s).ok());
            let primed = alerted.is_some();
            let mut alerted = alerted.unwrap_or_default();
            alerted.retain(|id, _| ids.contains(id));
            for node in nodes.iter().filter(|n| {
                n.traffic_limit > 0 && n.mute_until <= now && alert_group_allowed(&allowed_groups, &n.group)
            }) {
                let Some(t) = traffic.get(&node.id) else { continue };
                let used = t.month_used(&node.traffic_mode);
                // i128: 100 × a limit near i64::MAX would overflow.
                let reached = |p: i64| used as i128 * 100 >= node.traffic_limit as i128 * p as i128;
                let step = if reached(100) {
                    100
                } else if reached(percent) {
                    percent
                } else {
                    0
                };
                // A step below the one recorded is a manual correction; storing it lets the
                // same crossing be announced again.
                let last = alerted.insert(node.id, (t.month_start.clone(), step));
                let told = last.is_some_and(|(period, last)| period == t.month_start && last >= step);
                if step == 0 || told || !primed {
                    continue;
                }
                let mode = match node.traffic_mode.as_str() {
                    "up" => "仅上行",
                    "down" => "仅下行",
                    "max" => "取较大值",
                    _ => "上下行相加",
                };
                let share = used as i128 * 100 / node.traffic_limit as i128;
                let detail = format!(
                    "已用 {share}%，{} / {}（{mode}），本期自 {} 起",
                    gb(used, node.traffic_base),
                    gb(node.traffic_limit, node.traffic_base),
                    t.month_start
                );
                metered.push((node.name.as_str(), node.group.as_str(), detail));
            }
            // Announced only once recorded: unrecorded, the next sweep would announce
            // the same step again, every 30 seconds while writes fail.
            let state = serde_json::to_string(&alerted)?;
            let saved = if stored.as_ref() != Some(&state) {
                match app.db.set(TRAFFIC_ALERTED, &state) {
                    Ok(()) => true,
                    Err(e) => {
                        watch.steps.failed(("save", crate::db::error_code(&e)), e.context("saving them"));
                        false
                    }
                }
            } else {
                true
            };
            if saved {
                watch.steps.succeeded();
                notes.extend(batch_grouped("traffic", "⚠️", "流量提醒", metered));
            }
        }
    }
    sweep_thresholds(app, watch, &nodes, &live_reports, armed, now, &mut notes);
    Ok(notes)
}

fn item_cooldown_ready(
    cooldowns: &mut HashMap<(i64, String), i64>,
    node_id: i64,
    key: String,
    now: i64,
) -> bool {
    let k = (node_id, key);
    if cooldowns.get(&k).is_some_and(|&last| now >= last && now - last < ITEM_ALERT_COOLDOWN) {
        return false;
    }
    cooldowns.insert(k, now);
    true
}

fn is_container_crashed(c: &crate::agent_ws::ContainerInfo) -> bool {
    let state = c.state.trim().to_ascii_lowercase();
    let status_lc = c.status.to_ascii_lowercase();
    if state == "dead" || status_lc.contains("unhealthy") {
        return true;
    }
    if state == "exited" {
        return !c.status.starts_with("Exited (0)") && !c.status.contains("(0)");
    }
    false
}

fn smart_issue(s: &crate::agent_ws::SmartInfo) -> Option<String> {
    let h = s.health.trim().to_ascii_lowercase();
    let label = if s.model.is_empty() {
        s.device.clone()
    } else {
        format!("{} ({})", s.device, s.model)
    };
    if matches!(h.as_str(), "crit" | "bad" | "failed") {
        return Some(format!("硬盘 {label} 健康状态危急（{}）", s.health));
    }
    if let Some(wear) = s.wear_pct.filter(|&w| w >= 90) {
        return Some(format!("硬盘 {label} 寿命已磨损 {wear}%"));
    }
    None
}

fn sweep_thresholds(
    app: &App,
    watch: &mut Watch,
    nodes: &[crate::db::Node],
    live_reports: &HashMap<i64, Option<crate::agent_ws::Report>>,
    armed: bool,
    now: i64,
    notes: &mut Vec<Note>,
) {
    let cpu_th = number(app, "notify_cpu");
    let mem_th = number(app, "notify_mem");
    let disk_th = number(app, "notify_disk");
    let loss_th = number(app, "notify_loss");
    let loss_mins = number(app, "notify_loss_mins");
    let metric_mins = number(app, "notify_metric_mins");
    let loss_sweeps = debounce_sweeps(loss_mins);
    let metric_sweeps = debounce_sweeps(metric_mins);
    // Keep loss sample window short & responsive (180s min) so `notify_loss_mins`
    // controls sustained consecutive sweep confirmation without double-delaying alerts.
    let loss_window = 180;
    let allowed_groups = parse_notify_groups(app);
    let cert_th = number(app, "notify_cert");
    let check_containers = container_alerts(app);
    let check_smart = smart_alerts(app);
    let check_services = service_alerts(app);
    let check_oom = oom_alerts(app);
    let check_homelab = homelab_alerts(app);

    watch.thresholds.retain(|(_, kind), _| match kind {
        MetricKind::Cpu => cpu_th > 0,
        MetricKind::Mem => mem_th > 0,
        MetricKind::Disk => disk_th > 0,
        MetricKind::Loss => loss_th > 0,
    });
    if cert_th <= 0 {
        watch.cert_alerted.clear();
    }
    if !check_containers {
        watch.container_alerted.clear();
    }
    if !check_smart {
        watch.smart_alerted.clear();
    }
    if !check_services {
        watch.service_down.clear();
    }
    if !check_oom {
        watch.oom_seen.clear();
    }
    if !check_homelab {
        watch.homelab_alerted.clear();
    }
    if !armed {
        return;
    }

    for node in nodes {
        if !node.notify || !alert_group_allowed(&allowed_groups, &node.group) {
            for kind in [MetricKind::Cpu, MetricKind::Mem, MetricKind::Disk, MetricKind::Loss] {
                watch.thresholds.remove(&(node.id, kind));
            }
            watch.container_alerted.remove(&node.id);
            watch.smart_alerted.remove(&node.id);
            watch.service_down.remove(&node.id);
            watch.oom_seen.remove(&node.id);
            watch.homelab_alerted.remove(&node.id);
        } else if !live_reports.contains_key(&node.id) || node.mute_until > now {
            for kind in [MetricKind::Cpu, MetricKind::Mem, MetricKind::Disk, MetricKind::Loss] {
                if let Some(state) = watch.thresholds.get_mut(&(node.id, kind)) {
                    state.consecutive = 0;
                }
            }
        }
    }

    let (mut cpu_hi, mut cpu_ok) = (Vec::new(), Vec::new());
    let (mut mem_hi, mut mem_ok) = (Vec::new(), Vec::new());
    let (mut disk_hi, mut disk_ok) = (Vec::new(), Vec::new());
    let (mut loss_hi, mut loss_ok) = (Vec::new(), Vec::new());
    let mut container_bad = Vec::new();
    let mut smart_bad = Vec::new();
    let (mut service_bad, mut service_ok) = (Vec::new(), Vec::new());
    let mut oom_bad = Vec::new();
    let (mut homelab_bad, mut homelab_ok) = (Vec::new(), Vec::new());

    for node in nodes
        .iter()
        .filter(|n| n.notify && n.mute_until <= now && alert_group_allowed(&allowed_groups, &n.group))
    {
        let Some(Some(rep)) = live_reports.get(&node.id) else { continue };
        let grp = node.group.as_str();

        if cpu_th > 0 {
            if let Some(pct) = rep.figure("cpu").and_then(serde_json::Number::as_f64) {
                let state = watch.thresholds.entry((node.id, MetricKind::Cpu)).or_default();
                match state.step(pct, cpu_th, metric_sweeps) {
                    Some(true) => {
                        cpu_hi.push((node.name.as_str(), grp, format!("当前 {pct:.1}%（阈值 {cpu_th}%）")));
                    }
                    Some(false) => cpu_ok.push((node.name.as_str(), grp, format!("当前 {pct:.1}%"))),
                    None => {}
                }
            }
        }

        if mem_th > 0 {
            let used = rep.figure("mem_used").and_then(serde_json::Number::as_f64);
            let total = rep
                .figure("mem_total")
                .and_then(serde_json::Number::as_f64)
                .or_else(|| (node.mem_total > 0).then_some(node.mem_total as f64));
            if let (Some(used), Some(total)) = (used, total.filter(|&t| t > 0.0)) {
                let pct = used * 100.0 / total;
                let state = watch.thresholds.entry((node.id, MetricKind::Mem)).or_default();
                match state.step(pct, mem_th, metric_sweeps) {
                    Some(true) => {
                        mem_hi.push((node.name.as_str(), grp, format!("当前 {pct:.1}%（阈值 {mem_th}%）")));
                    }
                    Some(false) => mem_ok.push((node.name.as_str(), grp, format!("当前 {pct:.1}%"))),
                    None => {}
                }
            }
        }

        if disk_th > 0 {
            let mut best: Option<(f64, Option<&str>)> = None;
            let used = rep.figure("disk_used").and_then(serde_json::Number::as_f64);
            let total = rep
                .figure("disk_total")
                .and_then(serde_json::Number::as_f64)
                .or_else(|| (node.disk_total > 0).then_some(node.disk_total as f64));
            if let (Some(used), Some(total)) = (used, total.filter(|&t| t > 0.0)) {
                best = Some((used * 100.0 / total, None));
            }
            for d in rep.disks().into_iter().flatten() {
                if d.total > 0 {
                    let p = d.used as f64 * 100.0 / d.total as f64;
                    if best.is_none_or(|(cur, mount)| {
                        p > cur || (mount.is_none() && p >= disk_th as f64 && (p - cur).abs() < 1e-6)
                    }) {
                        best = Some((p, Some(d.mount.as_str())));
                    }
                }
            }
            if let Some((pct, mount)) = best {
                let state = watch.thresholds.entry((node.id, MetricKind::Disk)).or_default();
                match state.step(pct, disk_th, metric_sweeps) {
                    Some(true) => {
                        let detail = match mount {
                            Some(m) => format!("分区 {m} 已用 {pct:.1}%（阈值 {disk_th}%）"),
                            None => format!("当前 {pct:.1}%（阈值 {disk_th}%）"),
                        };
                        disk_hi.push((node.name.as_str(), grp, detail));
                    }
                    Some(false) => disk_ok.push((node.name.as_str(), grp, format!("当前 {pct:.1}%"))),
                    None => {}
                }
            }
        }

        if check_containers {
            if let Some(containers) = rep.containers() {
                let mut current_bad = HashSet::new();
                let alerted = watch.container_alerted.entry(node.id).or_default();
                let cooldowns = &mut watch.item_cooldown;
                for c in containers {
                    if !c.name.is_empty() && is_container_crashed(c) {
                        current_bad.insert(c.name.clone());
                        if alerted.insert(c.name.clone())
                            && item_cooldown_ready(cooldowns, node.id, format!("c:{}", c.name), now)
                        {
                            let detail = if c.status.is_empty() {
                                format!("容器 {} 异常（{}）", c.name, c.state)
                            } else {
                                format!("容器 {} 异常（{} · {}）", c.name, c.state, c.status)
                            };
                            container_bad.push((node.name.as_str(), grp, detail));
                        }
                    }
                }
                alerted.retain(|name| current_bad.contains(name));
            }
        }

        if check_smart {
            if let Some(disks) = rep.smart() {
                let mut current_bad = HashSet::new();
                let alerted = watch.smart_alerted.entry(node.id).or_default();
                for s in disks {
                    if !s.device.is_empty() {
                        if let Some(detail) = smart_issue(s) {
                            current_bad.insert(s.device.clone());
                            if alerted.insert(s.device.clone()) {
                                smart_bad.push((node.name.as_str(), grp, detail));
                            }
                        }
                    }
                }
                alerted.retain(|dev| current_bad.contains(dev));
            }
        }

        if check_services {
            if let Some(services) = rep.services() {
                let mut current_down = HashSet::new();
                let mut reported_keys = HashSet::new();
                let down_set = watch.service_down.entry(node.id).or_default();
                let cooldowns = &mut watch.item_cooldown;
                for svc in services {
                    let key = if svc.target.is_empty() {
                        svc.name.clone()
                    } else {
                        svc.target.clone()
                    };
                    if key.is_empty() {
                        continue;
                    }
                    reported_keys.insert(key.clone());
                    let label = if svc.name.is_empty() {
                        key.clone()
                    } else if svc.kind.is_empty() {
                        svc.name.clone()
                    } else {
                        format!("{} ({})", svc.name, svc.kind)
                    };
                    if !svc.ok {
                        current_down.insert(key.clone());
                        let cd_key = format!("s:{key}");
                        if down_set.insert(key) && item_cooldown_ready(cooldowns, node.id, cd_key, now) {
                            let detail = if svc.detail.is_empty() {
                                format!("服务 {label} 异常停止")
                            } else {
                                format!("服务 {label} 异常（{}）", svc.detail)
                            };
                            service_bad.push((node.name.as_str(), grp, detail));
                        }
                    } else if down_set.remove(&key) {
                        service_ok.push((node.name.as_str(), grp, format!("服务 {label} 已恢复正常")));
                    }
                }
                down_set.retain(|k| current_down.contains(k) && reported_keys.contains(k));
            }
        }

        if check_oom {
            if let Some(kills) = rep.figure("oom_kills").and_then(serde_json::Number::as_u64) {
                let boot = rep.boot_id_str().unwrap_or("").to_owned();
                if let Some((prev_boot, prev_kills)) = watch.oom_seen.get(&node.id) {
                    if *prev_boot == boot && kills > *prev_kills {
                        let delta = kills - *prev_kills;
                        oom_bad.push((
                            node.name.as_str(),
                            grp,
                            format!("新增 {delta} 次内核 OOM 进程击杀（启动以来累计 {kills} 次）"),
                        ));
                    }
                }
                watch.oom_seen.insert(node.id, (boot, kills));
            }
        }

        if check_homelab {
            let alerted = watch.homelab_alerted.entry(node.id).or_default();
            let cooldowns = &mut watch.item_cooldown;
            if let Some(ups) = rep.ups() {
                let ups_bad = ups
                    .status
                    .split_whitespace()
                    .any(|tok| tok.eq_ignore_ascii_case("OB") || tok.eq_ignore_ascii_case("LB"));
                let key = "ups".to_owned();
                if ups_bad {
                    if alerted.insert(key)
                        && item_cooldown_ready(cooldowns, node.id, "h:ups".to_owned(), now)
                    {
                        homelab_bad.push((
                            node.name.as_str(),
                            grp,
                            format!(
                                "UPS 切换电池供电/低电量（状态 {} · 电量 {:.0}%）",
                                ups.status, ups.charge_pct
                            ),
                        ));
                    }
                } else if alerted.remove(&key) {
                    homelab_ok.push((
                        node.name.as_str(),
                        grp,
                        format!("UPS 市电已恢复（状态 {} · 电量 {:.0}%）", ups.status, ups.charge_pct),
                    ));
                }
            }
            if let Some(pools) = rep.zfs() {
                for pool in pools {
                    if pool.name.is_empty() {
                        continue;
                    }
                    let key = format!("zfs:{}", pool.name);
                    let unhealthy =
                        !pool.health.eq_ignore_ascii_case("ONLINE") || pool.errors > 0;
                    if unhealthy {
                        let cd_key = format!("h:{key}");
                        if alerted.insert(key) && item_cooldown_ready(cooldowns, node.id, cd_key, now) {
                            homelab_bad.push((
                                node.name.as_str(),
                                grp,
                                format!(
                                    "ZFS 存储池 {} 异常（状态 {} · 错误 {}）",
                                    pool.name, pool.health, pool.errors
                                ),
                            ));
                        }
                    } else if alerted.remove(&key) {
                        homelab_ok.push((
                            node.name.as_str(),
                            grp,
                            format!("ZFS 存储池 {} 已恢复 ONLINE", pool.name),
                        ));
                    }
                }
            }
        }
    }

    if loss_th > 0 {
        let candidates: Vec<i64> = nodes
            .iter()
            .filter(|n| {
                n.notify
                    && n.mute_until <= now
                    && alert_group_allowed(&allowed_groups, &n.group)
                    && live_reports.contains_key(&n.id)
            })
            .map(|n| n.id)
            .collect();
        if let Ok(losses) = app.db.recent_ping_loss_window(&candidates, now, loss_window) {
            for node in nodes.iter().filter(|n| {
                n.notify
                    && n.mute_until <= now
                    && alert_group_allowed(&allowed_groups, &n.group)
                    && live_reports.contains_key(&n.id)
            }) {
                if let Some((probe_name, pct)) = losses.get(&node.id) {
                    let state = watch.thresholds.entry((node.id, MetricKind::Loss)).or_default();
                    match state.step(*pct, loss_th, loss_sweeps) {
                        Some(true) => loss_hi.push((
                            node.name.as_str(),
                            node.group.as_str(),
                            format!("{probe_name} 丢包 {pct:.1}%（阈值 {loss_th}%）"),
                        )),
                        Some(false) => loss_ok.push((
                            node.name.as_str(),
                            node.group.as_str(),
                            format!("{probe_name} 丢包 {pct:.1}%"),
                        )),
                        None => {}
                    }
                }
            }
        }
    }

    notes.extend(batch_grouped("cpu", "🔥", "CPU 持续过高", cpu_hi));
    notes.extend(batch_grouped("cpu_ok", "🟢", "CPU 已恢复", cpu_ok));
    notes.extend(batch_grouped("mem", "⚠️", "内存占用过高", mem_hi));
    notes.extend(batch_grouped("mem_ok", "🟢", "内存已恢复", mem_ok));
    notes.extend(batch_grouped("disk", "💾", "磁盘空间告警", disk_hi));
    notes.extend(batch_grouped("disk_ok", "🟢", "磁盘空间已恢复", disk_ok));
    notes.extend(batch_grouped("loss", "📉", "探测丢包告警", loss_hi));
    notes.extend(batch_grouped("loss_ok", "🟢", "探测丢包已恢复", loss_ok));
    notes.extend(batch_grouped("container", "🐳", "容器异常退出", container_bad));
    notes.extend(batch_grouped("smart", "🚨", "硬盘 S.M.A.R.T. 预警", smart_bad));
    notes.extend(batch_grouped("service", "🚨", "守护服务异常", service_bad));
    notes.extend(batch_grouped("service", "🟢", "守护服务已恢复", service_ok));
    notes.extend(batch_grouped("oom", "💥", "内核 OOM 击杀告警", oom_bad));
    notes.extend(batch_grouped("homelab", "🏠", "Homelab 宿主机告警", homelab_bad));
    notes.extend(batch_grouped("homelab_ok", "🟢", "Homelab 宿主机已恢复", homelab_ok));

    if cert_th > 0 {
        if let Ok(tasks) = app.db.ping_tasks() {
            let today = Utc
                .timestamp_opt(now, 0)
                .single()
                .map_or_else(|| Utc::now().date_naive(), |dt| app.db.hub_zone().date(dt));
            watch.cert_alerted.retain(|id, _| tasks.iter().any(|t| t.id == *id));
            let mut cert_items: Vec<(String, String)> = Vec::new();
            for task in &tasks {
                if task.kind != "http" {
                    watch.cert_alerted.remove(&task.id);
                    continue;
                }
                let Some(days) = task.last_cert_days else { continue };
                if days > cert_th {
                    watch.cert_alerted.remove(&task.id);
                    continue;
                }
                let expired = days <= 0;
                let already = watch
                    .cert_alerted
                    .get(&task.id)
                    .is_some_and(|&(d, was_exp)| d == today && (was_exp || !expired));
                if already {
                    continue;
                }
                watch.cert_alerted.insert(task.id, (today, expired));
                let detail = if days < 0 {
                    format!("证书已过期 {} 天", -days)
                } else if days == 0 {
                    "证书今天到期".into()
                } else {
                    format!("证书还剩 {days} 天到期（阈值 {cert_th} 天）")
                };
                cert_items.push((task.name.clone(), detail));
            }
            let refs: Vec<(&str, String)> =
                cert_items.iter().map(|(n, d)| (n.as_str(), d.clone())).collect();
            notes.extend(batch("cert", "🔒", "SSL 证书即将到期", refs));
        }
    }
}

fn span(seconds: i64) -> String {
    let minutes = seconds.max(0) / 60;
    match (minutes / 1_440, minutes / 60 % 24, minutes % 60) {
        (0, 0, m) => format!("{m} 分钟"),
        (0, h, m) => format!("{h} 小时 {m} 分钟"),
        (d, h, _) => format!("{d} 天 {h} 小时"),
    }
}

fn site_name(app: &App) -> String {
    setting(app, "site_name").unwrap_or_else(|| "RustProbe".into())
}

/// Time in the hub's zone, with its offset: a hub whose zone was never set
/// commonly runs on UTC while its operator reads local time.
fn clock(ts: i64, zone: Zone) -> String {
    Utc.timestamp_opt(ts, 0)
        .single()
        .map(|t| zone.local(t).format("%m-%d %H:%M %:z").to_string())
        .unwrap_or_default()
}

/// GB in the node's provider's count, 1024³ or 10⁹ bytes, as the panel shows it.
fn gb(bytes: i64, base: u32) -> String {
    format!("{:.2} GB", bytes as f64 / f64::from(base).powi(3))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_ws::Agent;
    use crate::db::{Db, Node, NodePatch, TrafficPatch};
    use chrono::Local;

    fn app() -> App {
        App::for_test(Db::open(":memory:").unwrap())
    }

    fn node(app: &App, name: &str, notify: bool, last_seen: i64) -> i64 {
        let id = app
            .db
            .create_node(&Node { name: name.into(), traffic_reset_day: 1, ..Default::default() }, name)
            .unwrap();
        app.db.update_node(id, &NodePatch { notify: Some(notify), ..Default::default() }).unwrap();
        app.db.touch_seen(id, last_seen, &serde_json::Value::Null).unwrap();
        id
    }

    fn connect(app: &App, id: i64) {
        let (tx, _) = mpsc::channel(1);
        app.agents.write().unwrap().insert(id, Agent::new(1, tx));
    }

    /// Offline alerts are only marked while a channel exists to carry them.
    fn with_channel(app: &App) {
        app.db.set("notify_webhook_url", "http://127.0.0.1:9/").unwrap();
    }

    #[test]
    fn a_rendered_body_stays_json_whatever_the_values_contain() {
        let body = render(
            r#"{"t":"{{title}}","m":"{{message}}","n":"{{node}}","s":"{{site}}","x":"{{other}}"}"#,
            &sample(),
            r#"my "hub""#,
            Zone::System,
            true,
        );
        let parsed: Value = serde_json::from_str(&body).unwrap();
        // Single pass: the title's own "{{message}}" is text, not a placeholder.
        assert_eq!(parsed["t"], "{{message}}");
        assert_eq!(parsed["m"], "line\nline");
        assert_eq!(parsed["n"], r#"a"b\c"#);
        assert_eq!(parsed["s"], r#"my "hub""#);
        assert_eq!(parsed["x"], "{{other}}", "an unknown placeholder is left as written");
        // Telegram's text is not JSON: the same values arrive unescaped.
        assert_eq!(
            render("[{{site}}] {{node}}\n{{message}}", &sample(), "hub", Zone::System, false),
            "[hub] a\"b\\c\nline\nline"
        );

        assert_eq!(setting_error("notify_webhook_body", DEFAULT_BODY), None);
        assert!(setting_error("notify_webhook_body", r#"{"content": {{title}}}"#).is_some(), "unquoted");
        assert!(setting_error("notify_webhook_headers", "Authorization Bearer x").is_some());
        assert_eq!(setting_error("notify_webhook_headers", "Authorization: Bearer x\n\nX-Id: 1"), None);
        assert!(setting_error("notify_telegram_token", "123:abc/../x").is_some(), "goes into the path");
        assert_eq!(setting_error("notify_telegram_token", "123456:AA-b_c"), None);
        for chat in ["-1001234", "42", "@my_channel", ""] {
            assert_eq!(setting_error("notify_telegram_chat", chat), None, "{chat}");
        }
        assert!(setting_error("notify_telegram_chat", "-").is_some());
        assert!(
            setting_error("notify_expiry_sent", "2026-01-01").is_some(),
            "internal state is not a setting"
        );
        assert!(setting_error("notify_unknown", "").is_some(), "an empty value does not make a key known");
        assert_eq!(setting_error("notify_grace", "30"), None);
        assert!(setting_error("notify_grace", "31").is_some(), "the grace period stops at FLAP_GRACE");

        // A long list is cut to what Discord and WeCom accept; `node` stays whole.
        let names: Vec<String> = (0..60).map(|i| format!("n{i}")).collect();
        let note =
            batch("offline", "🔴", "离线", names.iter().map(|n| (n.as_str(), "d".into())).collect()).unwrap();
        assert_eq!(note.title, "🔴 60 台节点离线");
        assert_eq!(note.message.lines().count(), LISTED + 1);
        assert!(note.message.ends_with("……另外 40 台"));
        assert_eq!(note.node.split(", ").count(), 60);
    }

    #[test]
    fn offline_is_announced_once_after_the_grace_period_and_paired_with_the_return() {
        let app = app();
        let now = 1_000_000;
        let a = node(&app, "a", true, now - 600);
        node(&app, "b", true, now - 600);
        let quiet = node(&app, "quiet", false, now - 600);
        let brief = node(&app, "brief", true, now - 600);
        let mut watch = Watch::default();

        // Nothing is marked while no channel could carry the alert, so the nodes
        // are still reported once one is configured.
        assert!(
            sweep(&app, &mut watch, now, now).unwrap().is_empty(),
            "the grace period starts when seen absent"
        );
        assert!(sweep(&app, &mut watch, now + 180, now + 180).unwrap().is_empty(), "no channel");
        with_channel(&app);
        connect(&app, brief);
        let notes = sweep(&app, &mut watch, now + 210, now + 210).unwrap();
        assert_eq!(notes.len(), 1, "two nodes down in one sweep are one alert");
        assert_eq!(notes[0].title, "🔴 2 台节点离线");
        assert_eq!(notes[0].node, "b, a", "not the opted-out node, nor one back within the grace period");
        assert!(sweep(&app, &mut watch, now + 240, now + 240).unwrap().is_empty(), "announced once");

        // A restart forgets nothing that was announced: the state is in the row.
        let mut restarted = Watch::default();
        assert!(sweep(&app, &mut restarted, now + 300, now + 300).unwrap().is_empty());
        assert!(sweep(&app, &mut restarted, now + 900, now + 900).unwrap().is_empty());

        connect(&app, a);
        connect(&app, quiet);
        let notes = sweep(&app, &mut restarted, now + 900, now + 900).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].event, "online");
        assert_eq!(notes[0].title, "🟢 a 恢复在线", "only the node whose absence was announced");
        assert_eq!(notes[0].message, "离线 25 分钟");
        assert!(sweep(&app, &mut restarted, now + 930, now + 930).unwrap().is_empty());
    }

    /// Absences are timed on the monotonic clock: a hub started on a clock hours
    /// fast, which NTP then corrects, still reports within the grace period.
    #[test]
    fn a_clock_corrected_after_startup_does_not_hold_an_offline_alert_back() {
        let app = app();
        with_channel(&app);
        let now = 1_000_000;
        node(&app, "a", true, now - 600);
        let mut watch = Watch::default();
        assert!(sweep(&app, &mut watch, now + 8 * 3_600, 0).unwrap().is_empty());
        assert!(sweep(&app, &mut watch, now + 150, 150).unwrap().is_empty(), "inside the grace period");
        let notes = sweep(&app, &mut watch, now + 180, 180).unwrap();
        assert_eq!(notes.len(), 1, "announced once the grace period has passed");
        assert_eq!(notes[0].event, "offline");
    }

    /// A stall, during which agents cannot reconnect, counts as one sweep toward
    /// an absence, and the sweep after it runs a whole `SWEEP` after release,
    /// however short the hold-up.
    #[tokio::test(start_paused = true)]
    async fn a_stall_counts_as_one_sweep() {
        let mut pace = Pace::new();
        assert_eq!(pace.next().await, 0);
        assert_eq!(pace.next().await, 30);
        // The sweep at 30 is held up for 250 s, as by a vacuum holding the
        // database; 250 s ends off the 30 s grid.
        tokio::time::advance(Duration::from_secs(250)).await;
        let released = tokio::time::Instant::now();
        assert_eq!(pace.next().await, 60, "the stall is one sweep, not the time it took");
        assert_eq!(released.elapsed(), SWEEP, "a whole sweep after release, not at once");
        assert_eq!(pace.next().await, 90);
        assert_eq!(released.elapsed(), 2 * SWEEP, "and SWEEP apart from then on");
        // A hold-up shorter than a sweep still leaves a whole sweep after it.
        tokio::time::advance(Duration::from_secs(20)).await;
        let released = tokio::time::Instant::now();
        assert_eq!(pace.next().await, 120);
        assert_eq!(released.elapsed(), SWEEP, "a whole sweep after a short hold-up too");
    }

    /// A node already away when a stall begins is not announced the moment it
    /// ends: its agent could not reconnect while the database was held.
    #[test]
    fn a_stall_does_not_count_toward_the_grace_period() {
        let app = app();
        with_channel(&app);
        let now = 1_000_000;
        node(&app, "a", true, now - 60);
        let mut watch = Watch::default();
        assert!(sweep(&app, &mut watch, now, 0).unwrap().is_empty());
        // The sweep at 30 is held up for 250 s and the next runs SWEEP after
        // release: the stall is one sweep on the sweep clock.
        assert!(sweep(&app, &mut watch, now + 30, 30).unwrap().is_empty(), "the stall is not counted");
        assert!(sweep(&app, &mut watch, now + 310, 60).unwrap().is_empty(), "the sweep after release");
        assert!(sweep(&app, &mut watch, now + 400, 150).unwrap().is_empty(), "inside the grace period");
        assert_eq!(
            sweep(&app, &mut watch, now + 430, 180).unwrap().len(),
            1,
            "announced after the grace period"
        );
    }

    /// A node lost during a stall, first seen absent by the sweep it held up,
    /// is announced no sooner than a whole grace period after release.
    #[tokio::test(start_paused = true)]
    async fn a_node_lost_during_a_stall_has_the_whole_grace_period_after_it() {
        let app = app();
        with_channel(&app);
        let now = 1_000_000;
        let a = node(&app, "a", true, now - 10);
        connect(&app, a);
        let mut watch = Watch::default();
        let mut pace = Pace::new();
        assert!(sweep(&app, &mut watch, now, pace.next().await).unwrap().is_empty());
        let held = pace.next().await;
        // Held up for 250 s; the agent gives up on the silent hub meanwhile.
        tokio::time::advance(Duration::from_secs(250)).await;
        app.agents.write().unwrap().clear();
        let released = tokio::time::Instant::now();
        assert!(sweep(&app, &mut watch, now, held).unwrap().is_empty(), "first seen absent");
        let grace = Duration::from_secs(180);
        while released.elapsed() <= grace {
            let steady = pace.next().await;
            let notes = sweep(&app, &mut watch, now, steady).unwrap();
            if !notes.is_empty() {
                assert_eq!(released.elapsed(), grace, "announced {:?} after release", released.elapsed());
                return;
            }
        }
        panic!("not announced once the grace period had passed");
    }

    /// The wall clock jumping forward neither shortens the grace period nor the
    /// longer one a flapping node is held to.
    #[test]
    fn a_clock_moved_forward_shortens_no_grace_period() {
        let app = app();
        with_channel(&app);
        let now = 1_000_000;
        let a = node(&app, "a", true, now - 60);
        let mut watch = Watch::default();
        let hour = 3_600;
        assert!(sweep(&app, &mut watch, now, 0).unwrap().is_empty());
        assert!(sweep(&app, &mut watch, now + 24 * hour, 150).unwrap().is_empty(), "inside the grace period");
        assert_eq!(sweep(&app, &mut watch, now + 24 * hour, 180).unwrap().len(), 1);

        // Back after an announced absence, then gone again within the hour:
        // flapping, so the absence must last FLAP_GRACE whatever the wall says.
        connect(&app, a);
        assert_eq!(sweep(&app, &mut watch, now + 24 * hour, 300).unwrap()[0].event, "online");
        app.agents.write().unwrap().clear();
        assert!(sweep(&app, &mut watch, now + 25 * hour, 400).unwrap().is_empty());
        assert!(sweep(&app, &mut watch, now + 48 * hour, 400 + FLAP_GRACE - 30).unwrap().is_empty());
        assert_eq!(sweep(&app, &mut watch, now + 48 * hour, 400 + FLAP_GRACE).unwrap().len(), 1);
    }

    /// A report stamped before the clock was corrected backwards is announced
    /// as no later than now, and the outage that follows reads as its length.
    #[test]
    fn a_report_stamped_ahead_of_the_clock_is_announced_as_now() {
        let app = app();
        with_channel(&app);
        let now = 1_000_000;
        let a = node(&app, "a", true, now + 8 * 3_600);
        let mut watch = Watch::default();
        assert!(sweep(&app, &mut watch, now, 0).unwrap().is_empty());
        let notes = sweep(&app, &mut watch, now + 180, 180).unwrap();
        assert_eq!(notes[0].message, format!("最后上报 {}", clock(now + 180, Zone::System)));
        connect(&app, a);
        let notes = sweep(&app, &mut watch, now + 2 * 3_600, 7_200).unwrap();
        assert!(notes[0].message.starts_with("离线 1 小时"), "{}", notes[0].message);
    }

    #[test]
    fn a_telegram_text_stored_as_the_default_follows_it() {
        let app = app();
        app.db.set("notify_telegram_text", DEFAULT_TEXT).unwrap();
        unpin_default_text(&app).unwrap();
        assert_eq!(app.db.get("notify_telegram_text").as_deref(), Some(""));
        app.db.set("notify_telegram_text", "{{title}}").unwrap();
        unpin_default_text(&app).unwrap();
        assert_eq!(
            app.db.get("notify_telegram_text").as_deref(),
            Some("{{title}}"),
            "an edited text is kept"
        );
    }

    #[test]
    fn a_webhook_url_is_http_or_https() {
        assert_eq!(setting_error("notify_webhook_url", "https://example.com/hook"), None);
        assert_eq!(setting_error("notify_webhook_url", "http://10.0.0.2:8080/"), None, "a relay nearby");
        assert!(setting_error("notify_webhook_url", "ftp://example.com/").is_some());
        assert!(setting_error("notify_webhook_url", "example.com/hook").is_some());
    }

    #[test]
    fn an_absence_within_the_grace_period_is_not_an_outage() {
        let app = app();
        with_channel(&app);
        let now = 1_000_000;
        node(&app, "n", true, now - 600);
        let mut watch = Watch::default();
        assert!(
            sweep(&app, &mut watch, now, now).unwrap().is_empty(),
            "the grace period starts when seen absent"
        );
        assert!(
            sweep(&app, &mut watch, now + 150, now + 150).unwrap().is_empty(),
            "inside the default three minutes"
        );
        assert_eq!(sweep(&app, &mut watch, now + 210, now + 210).unwrap().len(), 1);
    }

    /// `last_seen` is written once a minute at best, and once per report for an
    /// agent reporting less often. Measured from it, a restart of an agent on a
    /// five-minute interval would be past the grace period the moment a sweep
    /// caught it.
    #[test]
    fn a_restart_is_not_an_outage_however_old_the_last_report_is() {
        let app = app();
        with_channel(&app);
        let now = 1_000_000;
        let id = node(&app, "slow", true, now - 240);
        connect(&app, id);
        let mut watch = Watch::default();
        assert!(sweep(&app, &mut watch, now, now).unwrap().is_empty());
        app.agents.write().unwrap().remove(&id);
        assert!(sweep(&app, &mut watch, now + 30, now + 30).unwrap().is_empty(), "absent for one sweep");
        connect(&app, id);
        assert!(sweep(&app, &mut watch, now + 60, now + 60).unwrap().is_empty());
    }

    #[test]
    fn a_flapping_node_is_reported_only_once_an_absence_outlasts_half_an_hour() {
        let app = app();
        let t = 1_000_000;
        with_channel(&app);
        let id = node(&app, "flappy", true, t);
        let mut watch = Watch::default();
        let mut at = |now: i64| -> Vec<&'static str> {
            sweep(&app, &mut watch, now, now).unwrap().into_iter().map(|n| n.event).collect()
        };
        let back = |now| {
            connect(&app, id);
            app.db.touch_seen(id, now, &serde_json::Value::Null).unwrap();
        };
        let gone = |last_seen| {
            app.agents.write().unwrap().remove(&id);
            app.db.touch_seen(id, last_seen, &serde_json::Value::Null).unwrap();
        };

        // A five-minute absence is an ordinary outage.
        assert!(at(t).is_empty());
        assert_eq!(at(t + 300), ["offline"]);
        back(t + 330);
        assert_eq!(at(t + 330), ["online"]);
        // Gone again ten minutes later: flapping, so ten minutes pass in silence,
        // but an absence that reaches half an hour is still reported.
        gone(t + 900);
        assert!(at(t + 900).is_empty());
        assert!(at(t + 1_500).is_empty());
        assert_eq!(at(t + 2_700), ["offline"]);
        back(t + 2_730);
        assert_eq!(at(t + 2_730), ["online"]);

        // An hour online restores the ordinary grace period.
        gone(t + 2_730 + 3_600);
        assert!(at(t + 2_730 + 3_600).is_empty());
        assert_eq!(at(t + 2_730 + 3_600 + 180), ["offline"]);
        back(t + 6_600);
        at(t + 6_600);

        // A 30-second absence, an agent restart, is not a flap.
        gone(t + 10_800);
        at(t + 10_830);
        back(t + 10_860);
        at(t + 10_860);
        gone(t + 11_000);
        assert!(at(t + 11_000).is_empty());
        assert_eq!(at(t + 11_180), ["offline"], "the next absence keeps the ordinary grace period");
    }

    /// A node created after a delete gets a fresh id, and a node's first
    /// connection is not a return from an outage: either would put a new node on
    /// the flapping grace period or suppress its first traffic alert.
    #[test]
    fn a_new_node_starts_with_no_absence_return_or_traffic_step() {
        let app = app();
        with_channel(&app);
        let (t, gb) = (1_000_000, 1i64 << 30);
        let metered = |id: i64| {
            app.db
                .update_node(id, &NodePatch { traffic_limit: Some(100 * gb), ..Default::default() })
                .unwrap();
            let patch = TrafficPatch { month_rx: Some(90 * gb), month_tx: Some(0), ..Default::default() };
            app.db.set_traffic(id, &patch).unwrap();
        };
        // Primed, as on a hub that has stored steps before.
        app.db.set(TRAFFIC_ALERTED, "{}").unwrap();
        let mut watch = Watch::default();
        let mut at = |now: i64| -> Vec<&'static str> {
            sweep(&app, &mut watch, now, now).unwrap().into_iter().map(|n| n.event).collect()
        };

        let old = node(&app, "old", false, t);
        metered(old);
        assert_eq!(at(t), ["traffic"]);
        app.db.delete_node(old).unwrap();
        assert!(at(t + 30).is_empty());

        let new = node(&app, "new", true, 0);
        assert_ne!(new, old, "a deleted node's id is not issued again");
        metered(new);
        assert_eq!(at(t + 60), ["traffic"]);
        connect(&app, new);
        app.db.touch_seen(new, t + 600, &serde_json::Value::Null).unwrap();
        assert!(at(t + 600).is_empty());
        app.agents.write().unwrap().remove(&new);
        assert!(at(t + 630).is_empty());
        assert_eq!(at(t + 810), ["offline"], "the ordinary grace period");
    }

    #[test]
    fn traffic_is_written_in_the_providers_gb() {
        assert_eq!(gb(3 << 30, 1024), "3.00 GB");
        assert_eq!(gb(1_500_000_000, 1000), "1.50 GB");
    }

    #[test]
    fn traffic_is_announced_at_the_threshold_and_at_the_allowance_once_each() {
        let app = app();
        let id = node(&app, "t", false, 0);
        let gb = 1i64 << 30;
        app.db.update_node(id, &NodePatch { traffic_limit: Some(100 * gb), ..Default::default() }).unwrap();
        let mut watch = Watch::default();
        let used = |month_rx: i64| {
            app.db.set_traffic(
                id,
                &TrafficPatch { month_rx: Some(month_rx), month_tx: Some(0), ..Default::default() },
            )
        };
        let titles = |watch: &mut Watch| -> Vec<String> {
            let notes = sweep(&app, watch, 0, 0).unwrap().into_iter().filter(|n| n.event == "traffic");
            notes.map(|n| format!("{} {}", n.title, n.message.split('，').next().unwrap())).collect()
        };

        used(85 * gb).unwrap();
        assert!(titles(&mut watch).is_empty());
        assert!(titles(&mut watch).is_empty(), "no channel");
        with_channel(&app);
        assert_eq!(
            titles(&mut watch),
            ["⚠️ t 流量提醒 已用 85%"],
            "a crossing made before the channel existed"
        );
        let mut watch = Watch::default();
        assert!(titles(&mut watch).is_empty(), "a restart does not repeat a step announced before it");
        used(10 * gb).unwrap();
        assert!(titles(&mut watch).is_empty(), "below the threshold");
        used(81 * gb).unwrap();
        assert_eq!(
            titles(&mut watch),
            ["⚠️ t 流量提醒 已用 81%"],
            "a correction downward re-arms the crossing"
        );
        used(95 * gb).unwrap();
        assert!(titles(&mut watch).is_empty(), "no alert per percent between the two steps");
        used(100 * gb).unwrap();
        assert_eq!(titles(&mut watch), ["⚠️ t 流量提醒 已用 100%"]);
        assert!(titles(&mut watch).is_empty());

        app.db.set("notify_traffic", "0").unwrap();
        used(10 * gb).unwrap();
        titles(&mut watch);
        used(100 * gb).unwrap();
        assert!(titles(&mut watch).is_empty(), "0 turns the reminder off");
    }

    #[test]
    fn steps_crossed_while_the_hub_was_stopped_are_announced_on_its_return() {
        let app = app();
        with_channel(&app);
        let id = node(&app, "t", false, 0);
        let gb = 1i64 << 30;
        app.db.update_node(id, &NodePatch { traffic_limit: Some(100 * gb), ..Default::default() }).unwrap();
        let used = |month_rx: i64| {
            let patch = TrafficPatch { month_rx: Some(month_rx), month_tx: Some(0), ..Default::default() };
            app.db.set_traffic(id, &patch).unwrap();
        };
        let shares = |watch: &mut Watch| -> Vec<String> {
            let notes = sweep(&app, watch, 0, 0).unwrap().into_iter().filter(|n| n.event == "traffic");
            notes.map(|n| n.message.split('，').next().unwrap().to_owned()).collect()
        };

        // Upgraded from a release that stored nothing: recorded, not announced.
        used(85 * gb);
        assert!(shares(&mut Watch::default()).is_empty());
        // 80 % recorded before the restart, 100 % reached after it.
        used(100 * gb);
        assert_eq!(shares(&mut Watch::default()), ["已用 100%"]);
        assert!(shares(&mut Watch::default()).is_empty(), "announced once");
        // 70 % when stopped, 100 % on return.
        used(70 * gb);
        shares(&mut Watch::default());
        used(100 * gb);
        assert_eq!(shares(&mut Watch::default()), ["已用 100%"]);
        // A restored database brings its own steps to the running sweep.
        let mut watch = Watch::default();
        app.db.set(TRAFFIC_ALERTED, "{}").unwrap();
        assert_eq!(shares(&mut watch), ["已用 100%"]);
    }

    #[test]
    fn the_expiry_digest_is_sent_once_a_day_from_nine() {
        let app = app();
        let at = |h| Local.with_ymd_and_hms(2026, 9, 15, h, 0, 0).unwrap();
        for (name, date) in
            [("later", "2026-09-30"), ("soon", "2026-09-20"), ("today", "2026-09-15"), ("gone", "2026-09-14")]
        {
            let id = node(&app, name, false, 0);
            app.db.set_expiry(id, date).unwrap();
        }
        assert!(expiry_digest(&app, at(9)).unwrap().is_none(), "no channel, and the day is not spent");
        with_channel(&app);
        assert!(expiry_digest(&app, at(8)).unwrap().is_none(), "not before nine");
        let note = expiry_digest(&app, at(9)).unwrap().unwrap();
        assert_eq!(note.title, "⏳ 2 台节点即将到期");
        assert_eq!(note.message, "today · 2026-09-15 今天到期\nsoon · 2026-09-20 还剩 5 天");
        assert!(expiry_digest(&app, at(10)).unwrap().is_none(), "once per day");
    }

    #[test]
    fn threshold_hysteresis_and_ssl_cert_alerts_respect_deadband_and_deduplication() {
        let app = app();
        with_channel(&app);
        app.db.set("notify_cpu", "80").unwrap();
        app.db.set("notify_disk", "85").unwrap();
        app.db.set("notify_loss", "30").unwrap();
        app.db.set("notify_cert", "14").unwrap();

        let now = 1_700_000_000;
        let id = node(&app, "hk-1", true, now);
        connect(&app, id);

        let task = app
            .db
            .save_ping_task(&crate::db::PingTask {
                name: "官网 HTTPS".into(),
                target: "https://example.com".into(),
                interval: 60,
                kind: "http".into(),
                nodes: vec![id],
                ..Default::default()
            })
            .unwrap();
        app.db.update_ping_task_meta(id, task, Some(200), Some(7), None).unwrap();
        app.db
            .insert_pings(id, &[(task, now - 60, -1), (task, now - 30, 20), (task, now - 10, -1)])
            .unwrap();

        let set_live = |cpu: f64, part_used: u64| {
            let rep: crate::agent_ws::Report = serde_json::from_value(json!({
                "cpu": cpu,
                "disk_total": 100,
                "disk_used": 20,
                "disks": [{"mount": "/var/lib/docker", "fs": "ext4", "total": 100, "used": part_used}]
            }))
            .unwrap();
            app.agents.write().unwrap().get_mut(&id).unwrap().metrics = Some(rep);
        };

        let mut watch = Watch::default();
        set_live(85.0, 90);

        // Sweep 1: cert alerts immediately (once per day); CPU/disk/loss at 1/3 consecutive sweeps.
        let n1 = sweep(&app, &mut watch, now, 0).unwrap();
        assert_eq!(n1.iter().map(|n| n.event).collect::<Vec<_>>(), ["cert"]);
        assert!(n1[0].message.contains("还剩 7 天"));

        // Sweep 2: cert deduplicated for today; CPU/disk/loss at 2/3 consecutive sweeps.
        assert!(sweep(&app, &mut watch, now + 30, 30).unwrap().is_empty());

        // Sweep 3: CPU, disk partition, and packet loss all fire!
        let n3 = sweep(&app, &mut watch, now + 60, 60).unwrap();
        let events: Vec<&str> = n3.iter().map(|n| n.event).collect();
        assert_eq!(events, ["cpu", "disk", "loss"]);
        assert!(n3[1].message.contains("/var/lib/docker"));

        // Dropping to 77% (inside 80 - 5 = 75 deadband) does NOT recover yet.
        set_live(77.0, 82);
        assert!(sweep(&app, &mut watch, now + 90, 90).unwrap().is_empty());

        // Dropping below deadband (74% < 75%, 79% < 80%, and fresh clean pings) recovers all three!
        set_live(74.0, 79);
        app.db
            .insert_pings(
                id,
                &[(task, now + 100, 15), (task, now + 110, 15), (task, now + 120, 15), (task, now + 130, 15),
                  (task, now + 140, 15), (task, now + 150, 15), (task, now + 160, 15), (task, now + 170, 15)],
            )
            .unwrap();
        let n4 = sweep(&app, &mut watch, now + 180, 180).unwrap();
        let ok_events: Vec<&str> = n4.iter().map(|n| n.event).collect();
        assert_eq!(ok_events, ["cpu_ok", "disk_ok", "loss_ok"]);

        // Next calendar day: SSL cert alerts again!
        let next_day = now + 86_400;
        let n5 = sweep(&app, &mut watch, next_day, 300).unwrap();
        assert_eq!(n5.iter().map(|n| n.event).collect::<Vec<_>>(), ["cert"]);
    }

    #[test]
    fn v17_channel_routing_hmac_signing_maintenance_mute_and_hardware_alerts_work() {
        let app = app();
        // Named channel only (no legacy setting channel!) still arms sweeps.
        let ch_apac = app
            .db
            .create_notify_channel(&NotifyChannelInput {
                name: "亚太硬件群".into(),
                kind: "feishu".into(),
                target: "https://open.feishu.cn/open-apis/bot/v2/hook/apac".into(),
                secret: "feishu-sec".into(),
                clear_secret: false,
                groups: "亚太主力".into(),
                events: "offline,hardware".into(),
                enabled: true,
            })
            .unwrap();
        let ch_eu = app
            .db
            .create_notify_channel(&NotifyChannelInput {
                name: "欧洲负载群".into(),
                kind: "dingtalk".into(),
                target: "https://oapi.dingtalk.com/robot/send?access_token=xyz".into(),
                secret: "SEC-ding".into(),
                clear_secret: false,
                groups: "欧洲备份".into(),
                events: "load".into(),
                enabled: true,
            })
            .unwrap();
        assert!(has_any_channel(&app));

        // Verify Feishu & DingTalk HMAC-SHA256 signatures are deterministic and non-empty
        let fs_sig = feishu_sign(1_700_000_000, "feishu-sec");
        assert!(!fs_sig.is_empty());
        assert_eq!(fs_sig, feishu_sign(1_700_000_000, "feishu-sec"));
        let dt_url = dingtalk_signed_url(
            "https://oapi.dingtalk.com/robot/send?access_token=xyz",
            1_700_000_000_000,
            "SEC-ding",
        );
        assert!(dt_url.contains("&timestamp=1700000000000&sign="));

        // Maintenance mute suppresses offline & hardware alerts while active
        let now = 1_800_000_000;
        let muted_id = node(&app, "hk-muted", true, now - 600);
        app.db
            .update_node(
                muted_id,
                &NodePatch { group: Some("亚太主力".into()), mute_until: Some(now + 3600), ..Default::default() },
            )
            .unwrap();
        let mut watch = Watch::default();
        assert!(sweep(&app, &mut watch, now, 0).unwrap().is_empty());
        assert!(
            sweep(&app, &mut watch, now + 300, 300).unwrap().is_empty(),
            "muted node does not fire offline alert"
        );

        // Active node in 亚太主力 triggers container & SMART hardware alerts, deduplicated
        app.db.set("notify_container", "on").unwrap();
        app.db.set("notify_smart", "on").unwrap();
        let live_id = node(&app, "sg-prod", true, now);
        app.db
            .update_node(live_id, &NodePatch { group: Some("亚太主力".into()), ..Default::default() })
            .unwrap();
        connect(&app, live_id);
        let rep: crate::agent_ws::Report = serde_json::from_value(json!({
            "cpu": 10.0,
            "containers": [
                {"name": "web", "image": "nginx", "state": "running", "status": "Up 2d", "cpu": 1.0, "mem": 100},
                {"name": "worker", "image": "app", "state": "exited", "status": "Exited (137) 1m ago", "cpu": 0.0, "mem": 0}
            ],
            "smart": [
                {"device": "nvme0n1", "model": "990 PRO", "health": "crit", "temp": 55.0, "wear_pct": 95}
            ]
        }))
        .unwrap();
        app.agents.write().unwrap().get_mut(&live_id).unwrap().metrics = Some(rep);

        let notes = sweep(&app, &mut watch, now + 330, 330).unwrap();
        assert_eq!(notes.iter().map(|n| n.event).collect::<Vec<_>>(), ["container", "smart"]);
        assert!(notes[0].message.contains("worker"));
        assert!(notes[1].message.contains("nvme0n1"));

        // Group & event routing check: 亚太硬件群 matches, 欧洲负载群 does NOT match
        let apac_row = app.db.notify_channel(ch_apac).unwrap().unwrap();
        let eu_row = app.db.notify_channel(ch_eu).unwrap().unwrap();
        assert!(channel_matches(&apac_row, &notes[0]));
        assert!(channel_matches(&apac_row, &notes[1]));
        assert!(!channel_matches(&eu_row, &notes[0]));

        // Next sweep with same broken container/disk does NOT repeat the alerts
        assert!(sweep(&app, &mut watch, now + 360, 360).unwrap().is_empty());
    }

    #[test]
    fn v18_service_alerts_oom_increment_detection_and_fleet_digest_work() {
        let app = app();
        with_channel(&app);
        let now = 1_850_000_000;
        let id = node(&app, "jp-core", true, now);
        app.db
            .update_node(
                id,
                &NodePatch { price: Some(12.0), currency: Some("USD".into()), ..Default::default() },
            )
            .unwrap();
        connect(&app, id);

        let set_report = |boot: &str, oom: u64, nginx_ok: bool| {
            let rep: crate::agent_ws::Report = serde_json::from_value(json!({
                "boot_id": boot,
                "cpu": 5.0,
                "oom_kills": oom,
                "services": [{
                    "detail": if nginx_ok { "active" } else { "inactive" },
                    "kind": "systemd",
                    "name": "nginx",
                    "ok": nginx_ok,
                    "target": "systemd:nginx"
                }]
            }))
            .unwrap();
            app.agents.write().unwrap().get_mut(&id).unwrap().metrics = Some(rep);
        };

        let mut watch = Watch::default();
        // Sweep 1: baseline oom_kills = 3 (no alert on initial baseline), nginx down -> service alert!
        set_report("boot-1", 3, false);
        let n1 = sweep(&app, &mut watch, now, 0).unwrap();
        assert_eq!(n1.len(), 1);
        assert_eq!(n1[0].event, "service");
        assert!(n1[0].title.contains("守护服务异常"));

        // Sweep 2: oom_kills climbs 3 -> 5 under same boot_id, nginx still down -> only oom fires!
        set_report("boot-1", 5, false);
        let n2 = sweep(&app, &mut watch, now + 30, 30).unwrap();
        assert_eq!(n2.len(), 1);
        assert_eq!(n2[0].event, "oom");
        assert!(n2[0].message.contains("新增 2 次"));

        // Sweep 3: nginx recovers, reboot resets oom_kills to 0 -> only service recovery fires!
        set_report("boot-2", 0, true);
        let n3 = sweep(&app, &mut watch, now + 60, 60).unwrap();
        assert_eq!(n3.len(), 1);
        assert_eq!(n3[0].event, "service");
        assert!(n3[0].title.contains("已恢复"));

        // Scheduled daily fleet digest respects digest_schedule & digest_hour and deduplicates per day
        app.db.set("digest_schedule", "daily").unwrap();
        app.db.set("digest_hour", "8").unwrap();
        let before_hour = Local.with_ymd_and_hms(2026, 12, 1, 7, 30, 0).unwrap();
        let at_hour = Local.with_ymd_and_hms(2026, 12, 1, 8, 0, 0).unwrap();
        assert!(fleet_digest(&app, before_hour).unwrap().is_none());
        let digest = fleet_digest(&app, at_hour).unwrap().unwrap();
        assert_eq!(digest.event, "digest");
        assert!(digest.message.contains("USD 12.00"));
        assert!(fleet_digest(&app, at_hour).unwrap().is_none(), "sent at most once per day");
    }

    #[test]
    fn loss_debounce_duration_and_notify_groups_filter_work() {
        let app = app();
        with_channel(&app);
        app.db.set("notify_loss", "25").unwrap();
        app.db.set("notify_loss_mins", "2").unwrap(); // 2 min / 30s = 4 consecutive sweeps
        app.db.set("notify_groups", "主力线路").unwrap();

        let now = 1_700_100_000;
        let main_id = node(&app, "hk-main", true, now);
        app.db
            .update_node(
                main_id,
                &crate::db::NodePatch { group: Some("主力线路".into()), ..Default::default() },
            )
            .unwrap();
        let test_id = node(&app, "jp-test", true, now);
        app.db
            .update_node(
                test_id,
                &crate::db::NodePatch { group: Some("测试节点".into()), ..Default::default() },
            )
            .unwrap();
        connect(&app, main_id);
        connect(&app, test_id);

        let task = app
            .db
            .save_ping_task(&crate::db::PingTask {
                name: "广州移动".into(),
                target: "120.196.165.24:80".into(),
                interval: 60,
                kind: "tcp".into(),
                nodes: vec![main_id, test_id],
                ..Default::default()
            })
            .unwrap();
        for nid in [main_id, test_id] {
            app.db
                .insert_pings(nid, &[(task, now - 60, -1), (task, now - 30, -1), (task, now - 10, 20)])
                .unwrap();
            let rep: crate::agent_ws::Report = serde_json::from_value(json!({"cpu": 5.0})).unwrap();
            app.agents.write().unwrap().get_mut(&nid).unwrap().metrics = Some(rep);
        }

        let mut watch = Watch::default();
        // Sweeps 1..3: below 4-sweep (2-minute) debounce -> no alert yet!
        assert!(sweep(&app, &mut watch, now, 0).unwrap().is_empty());
        assert!(sweep(&app, &mut watch, now + 30, 30).unwrap().is_empty());
        assert!(sweep(&app, &mut watch, now + 60, 60).unwrap().is_empty());

        // Sweep 4: fires ONLY for hk-main (in 主力线路); jp-test is suppressed by notify_groups!
        let n4 = sweep(&app, &mut watch, now + 90, 90).unwrap();
        assert_eq!(n4.len(), 1);
        assert_eq!(n4[0].event, "loss");
        assert_eq!(n4[0].node, "hk-main");
        assert!(n4[0].title.contains("hk-main"));
        assert!(!n4[0].title.contains("jp-test"));
    }
}
