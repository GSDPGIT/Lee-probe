//! Sessions, the local emergency password, TOTP 2FA, WebAuthn Passkeys, and
//! GitHub / generic OIDC single sign-on.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::Utc;
use ring::hmac;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use tracing::{info, warn};

use crate::api::{answer, fail, json_answer, BodyResult};
pub use crate::api::Admin;
use crate::db::{PanelUserInput, SessionMeta};
use crate::{App, Shared, Shown};

pub const COOKIE: &str = "monitor_session";
const STATE_COOKIE: &str = "monitor_oauth_state";
const OIDC_STATE_COOKIE: &str = "monitor_oidc_state";
/// Internal settings holding the active TOTP Base32 secret and comma-separated
/// SHA-256 digests of unused recovery codes. Never returned by `/api/settings`.
pub const TOTP_SECRET: &str = "totp_secret";
pub const TOTP_RECOVERY: &str = "totp_recovery_hashes";
pub const TOTP_LAST_STEP: &str = "totp_last_step";
/// Read by name in the panel's `Login.tsx`.
const FAILURE_COOKIE: &str = "monitor_login_error";
const SESSION_DAYS: i64 = 14;
/// Failed password attempts allowed per address before it is shut out.
const MAX_ATTEMPTS: u32 = 5;
const LOCKOUT: Duration = Duration::from_secs(900);
/// Hard cap on tracked client keys so a distributed address flood cannot grow
/// the throttle map without bound.
const MAX_TRACKED_IPS: usize = 16_384;

/// How many password checks may run concurrently.
///
/// argon2 is deliberately expensive: one attempt costs 19 MiB and a tenth of a
/// core-second. Unbounded, that cost becomes a lever rather than a defence --
/// the lockout below bounds attempts per address, but nothing bounds the number
/// of addresses, which on IPv6 is a /64 the caller already controls.
///
/// Fixed at one: any limit at or above what the machine can run concurrently is
/// no limit at all. argon2 saturates a core, so a gate of four on a three-core
/// hub never reached four in flight and admitted a flood untouched -- 570 MB
/// against a unit file allowing 256. At one, 633 of 640 attempts are refused.
/// Deriving it from the core count would reopen the hole on smaller machines.
///
/// Refused rather than queued: a queue admits the same flood, merely later. The
/// cost is that two simultaneous sign-ins require one to retry.
const PASSWORD_CHECKS: usize = 1;
static PASSWORD_GATE: Semaphore = Semaphore::const_new(PASSWORD_CHECKS);

pub fn sha256(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

pub fn random_token() -> String {
    hex::encode(rand::random::<[u8; 32]>())
}

pub fn hash_password(password: &str) -> Result<String> {
    let salt =
        SaltString::encode_b64(&rand::random::<[u8; 16]>()).map_err(|e| anyhow::anyhow!("salt: {e}"))?;
    Ok(Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map_err(|e| anyhow::anyhow!("hash password: {e}"))?
        .to_string())
}

fn verify_password(password: &str, stored: &str) -> bool {
    PasswordHash::new(stored)
        .map(|parsed| Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok())
        .unwrap_or(false)
}

/// Per-address failure counter. The hub keeps two: one for the sign-in page,
/// one for agent registration (`App::registrations`).
pub struct Throttle {
    seen: Mutex<HashMap<IpAddr, (u32, Instant)>>,
    /// How long a failure is remembered. A field rather than the constant so
    /// tests can observe a lockout expire without sleeping for 15 minutes.
    window: Duration,
}

impl Default for Throttle {
    fn default() -> Self {
        Self { seen: Mutex::default(), window: LOCKOUT }
    }
}

impl Throttle {
    /// An IPv6 visitor holds a whole /64, so the full address as key would be a
    /// fresh bucket per attempt.
    fn key(ip: IpAddr) -> IpAddr {
        match ip {
            IpAddr::V6(v6) => IpAddr::V6((u128::from(v6) & (!0u128 << 64)).into()),
            v4 => v4,
        }
    }

    pub(crate) fn locked(&self, ip: IpAddr) -> bool {
        let ip = Self::key(ip);
        let mut map = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        match map.get(&ip) {
            Some((n, since)) if since.elapsed() < self.window => *n >= MAX_ATTEMPTS,
            Some(_) => {
                map.remove(&ip);
                false
            }
            None => false,
        }
    }

    /// Atomically records a bounded attempt and reports whether it was admitted.
    pub(crate) fn allow_attempt(&self, ip: IpAddr) -> bool {
        self.allow_burst(ip, MAX_ATTEMPTS, self.window)
    }

    pub(crate) fn allow_burst(&self, ip: IpAddr, limit: u32, window: Duration) -> bool {
        let ip = Self::key(ip);
        let mut map = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, (_, since)| since.elapsed() < window);
        if map.get(&ip).is_some_and(|(n, _)| *n >= limit) {
            return false;
        }
        if !map.contains_key(&ip) && map.len() >= MAX_TRACKED_IPS {
            if let Some(oldest) = map.iter().min_by_key(|(_, (_, since))| *since).map(|(k, _)| *k) {
                map.remove(&oldest);
            }
        }
        map.entry(ip).and_modify(|(n, _)| *n += 1).or_insert((1, Instant::now()));
        true
    }

    pub(crate) fn record_failure(&self, ip: IpAddr) {
        let ip = Self::key(ip);
        let mut map = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        // Addresses past their window are dropped here rather than allowed to
        // accumulate, which also restarts the count for a returning address.
        map.retain(|_, (_, since)| since.elapsed() < self.window);
        if !map.contains_key(&ip) && map.len() >= MAX_TRACKED_IPS {
            if let Some(oldest) = map.iter().min_by_key(|(_, (_, since))| *since).map(|(k, _)| *k) {
                map.remove(&oldest);
            }
        }
        map.entry(ip).or_insert((0, Instant::now())).0 += 1;
    }

    pub(crate) fn clear(&self, ip: IpAddr) {
        self.seen.lock().unwrap_or_else(|e| e.into_inner()).remove(&Self::key(ip));
    }
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|raw| raw.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_owned())
}

/// Session metadata for a request carrying a live session cookie.
pub fn session_user(app: &App, headers: &HeaderMap) -> Option<SessionMeta> {
    let token = cookie_value(headers, COOKIE)?;
    app.db.session_meta(&sha256(&token))
}

/// True when the request carries a live `admin` session cookie.
pub fn authed(app: &App, headers: &HeaderMap) -> bool {
    session_user(app, headers).is_some_and(|m| m.role == "admin")
}

fn set_cookie(name: &str, value: &str, max_age: i64, secure: bool) -> String {
    let mut cookie = format!("{name}={value}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}");
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

/// Digest of the caller's own session, so a session list can mark it.
pub fn current_session(headers: &HeaderMap) -> Option<String> {
    cookie_value(headers, COOKIE).map(|token| sha256(&token))
}

/// When a session with this expiry was issued. `issue_session` sets the expiry
/// to the issue time plus `SESSION_DAYS`, so this is exact rather than an
/// estimate; the two move together.
pub fn issued_at(expires_at: i64) -> i64 {
    expires_at - SESSION_DAYS * 86_400
}

fn new_session() -> (String, i64) {
    (random_token(), Utc::now().timestamp() + SESSION_DAYS * 86_400)
}

fn session_cookie(app: &App, headers: &HeaderMap, token: &str) -> String {
    set_cookie(COOKIE, token, SESSION_DAYS * 86_400, app.secure_cookies(headers))
}

pub fn issue_password_session(app: &App, headers: &HeaderMap, expected_hash: &str) -> Result<String> {
    let (token, expires) = new_session();
    if !app.db.create_password_session(&sha256(&token), expires, expected_hash)? {
        refuse!("登录凭据已变化，请重新登录");
    }
    Ok(session_cookie(app, headers, &token))
}

fn sso_epoch(app: &App, provider: &str) -> Result<String> {
    Ok(app.db.auth_setting(&format!("{provider}_session_epoch"))?.unwrap_or_default())
}

fn issue_sso_session(
    app: &App,
    headers: &HeaderMap,
    provider: &str,
    subject: &str,
    epoch: &str,
) -> Result<String> {
    let (token, expires) = new_session();
    if !app.db.create_sso_session(&sha256(&token), expires, provider, subject, epoch)? {
        refuse!("身份提供方配置已变化，请重新登录");
    }
    Ok(session_cookie(app, headers, &token))
}

#[derive(Deserialize)]
pub struct LoginBody {
    #[serde(default)]
    pub username: Option<String>,
    password: String,
    #[serde(default)]
    totp_code: Option<String>,
}

pub async fn login(
    State(app): State<crate::Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    let ip = client_ip(&app, &headers, peer.ip());
    if app.throttle.locked(ip) {
        return answer(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，稍后再试");
    }
    // Held across the check below, which is its purpose.
    let Ok(_permit) = PASSWORD_GATE.try_acquire() else {
        return answer(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，稍后再试");
    };
    let uname = body
        .username
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    if !uname.is_empty() && uname != "admin" {
        let found = match app.db.panel_user_by_username(&uname) {
            Ok(u) => u,
            Err(e) => return fail(e),
        };
        let password = body.password;
        let stored_hash = found.as_ref().map(|u| u.password_hash.clone()).unwrap_or_default();
        let has_user = !stored_hash.is_empty();
        // Run Argon2 against a dummy hash when the username is absent to close the timing oracle.
        let hash_to_check = has_user.then_some(stored_hash);
        let verified = match tokio::task::spawn_blocking(move || {
            static DUMMY_PASSWORD_HASH: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            let target = hash_to_check.as_deref().unwrap_or_else(|| {
                DUMMY_PASSWORD_HASH
                    .get_or_init(|| hash_password("lee-probe-dummy-timing-guard").unwrap_or_default())
                    .as_str()
            });
            verify_password(&password, target)
        })
        .await
        {
            Ok(ok) => has_user && ok,
            Err(e) => return fail(e),
        };
        let Some(user) = found.filter(|_| verified) else {
            app.throttle.record_failure(ip);
            return answer(StatusCode::UNAUTHORIZED, "用户名或密码错误");
        };
        let (token, expires) = new_session();
        let meta = match app.db.create_verified_user_session(
            &sha256(&token), expires, user.id, &uname, &user.password_hash,
        ) {
            Ok(Some(meta)) => meta,
            Ok(None) => return answer(StatusCode::UNAUTHORIZED, "登录凭据已变化，请重新登录"),
            Err(e) => return fail(e),
        };
        app.throttle.clear(ip);
        let _ = app.db.touch_panel_user_login(user.id, Utc::now().timestamp());
        crate::notify::signed_in(&app, &format!("子账号 ({})", meta.username), ip);
        return with_cookies(
            Json(serde_json::json!({"ok": true, "role": meta.role, "username": meta.username})),
            [session_cookie(&app, &headers, &token)],
        );
    }

    let stored = match app.db.auth_setting("admin_password_hash") {
        Ok(Some(hash)) => hash,
        Ok(None) => return answer(StatusCode::FORBIDDEN, "没有设置应急密码，无法用密码登录"),
        Err(e) => return fail(e),
    };
    let password = body.password;
    let expected_hash = stored.clone();
    let verified = match tokio::task::spawn_blocking(move || verify_password(&password, &stored)).await {
        Ok(ok) => ok,
        Err(e) => return fail(e),
    };
    if !verified {
        app.throttle.record_failure(ip);
        return answer(StatusCode::UNAUTHORIZED, "密码错误");
    }
    if let Some(secret_b32) = app.db.get(TOTP_SECRET).filter(|s| !s.is_empty()) {
        let code = body.totp_code.as_deref().map(str::trim).unwrap_or("");
        if code.is_empty() {
            return json_answer(
                StatusCode::PRECONDITION_REQUIRED,
                serde_json::json!({
                    "totp_required": true,
                    "error": "请输入两步验证动态口令",
                }),
            );
        }
        let valid_totp = match base32_decode(&secret_b32) {
            Some(secret) => {
                let _step_guard = crate::db::lock(&app.totp_step_lock);
                let last_step = app.db.get(TOTP_LAST_STEP).and_then(|s| s.parse::<u64>().ok());
                if let Some(matched_step) =
                    verify_totp_step(&secret, code, Utc::now().timestamp(), last_step)
                {
                    if let Err(e) = app.db.set(TOTP_LAST_STEP, &matched_step.to_string()) {
                        return fail(e);
                    }
                    true
                } else {
                    false
                }
            }
            None => false,
        };
        let valid_second_factor = if valid_totp {
            true
        } else {
            match consume_recovery_code(&app, code) {
                Ok(ok) => ok,
                Err(e) => return fail(e),
            }
        };
        if !valid_second_factor {
            app.throttle.record_failure(ip);
            return answer(StatusCode::UNAUTHORIZED, "动态口令或恢复码错误");
        }
    }
    app.throttle.clear(ip);
    match issue_password_session(&app, &headers, &expected_hash) {
        Ok(cookie) => {
            crate::notify::signed_in(&app, "应急密码", ip);
            with_cookies(
                Json(serde_json::json!({"ok": true, "role": "admin", "username": "admin"})),
                [cookie],
            )
        }
        Err(e) => fail(e),
    }
}

pub async fn logout(State(app): State<crate::Shared>, headers: HeaderMap) -> Response {
    if let Some(token) = cookie_value(&headers, COOKIE) {
        let _ = app.db.drop_session(&sha256(&token));
    }
    with_cookies(
        Json(serde_json::json!({"ok": true})),
        [set_cookie(COOKIE, "", 0, app.secure_cookies(&headers))],
    )
}

/// Step one of the OAuth exchange: issue a state nonce and redirect the browser
/// to GitHub. The nonce returns in step two and must match.
pub fn github_enabled(app: &App) -> bool {
    let list = allowed_logins(&app.db.get("github_allowed_users").unwrap_or_default());
    let bound = app.db.get(GITHUB_IDS).unwrap_or_default();
    app.db.get("github_client_id").is_some_and(|v| !v.trim().is_empty())
        && app.db.get("github_client_secret").is_some_and(|v| !v.is_empty())
        && list.iter().any(|entry| github_id(entry).is_some() || bound_id(&bound, entry).is_some())
}

pub async fn github_start(State(app): State<crate::Shared>, headers: HeaderMap) -> Response {
    if !github_enabled(&app) {
        return answer(StatusCode::PRECONDITION_FAILED, "GitHub 登录需要客户端凭据和已授权的 GitHub 账号 ID");
    }
    let Some(client_id) = app.db.get("github_client_id").filter(|v| !v.is_empty()) else {
        return answer(StatusCode::PRECONDITION_FAILED, "没有配置 GitHub 登录");
    };
    let state = random_token();
    let url = format!(
        "https://github.com/login/oauth/authorize?client_id={}&scope=read:user&state={state}",
        urlencode(&client_id),
    );
    with_cookies(Redirect::to(&url), [set_cookie(STATE_COOKIE, &state, 600, app.secure_cookies(&headers))])
}

/// Every field is optional. With required fields axum would reject a malformed
/// callback before the handler runs, returning a bare 400 and logging nothing;
/// GitHub also reports a refusal with `error` and no `code`.
#[derive(Deserialize, Default)]
pub struct Callback {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

pub async fn github_callback(
    State(app): State<crate::Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<Callback>,
) -> Response {
    // GitHub reports a refusal in the query string rather than the body.
    if let Some(error) = &query.error {
        let reason = query.error_description.as_deref().unwrap_or(error);
        let shown = if error == "access_denied" {
            "在 GitHub 上取消了授权"
        } else {
            "GitHub 拒绝了这次登录，原因见 hub 日志"
        };
        return unverified(
            &app,
            &headers,
            // Quoted: anyone can send this query string, and a newline in it
            // would print a line of their own into the hub's log.
            anyhow!("GitHub returned {error:?}: {reason:?}").context(Shown(shown.into())),
        );
    }
    // Reject a callback the browser did not initiate.
    let state = query.state.as_deref().unwrap_or_default();
    if state.is_empty() || cookie_value(&headers, STATE_COOKIE).as_deref() != Some(state) {
        let e = anyhow!("no state this browser was given");
        return unverified(&app, &headers, e.context(Shown("登录已过期，请从登录页重新开始".into())));
    }
    let Some(code) = query.code.as_deref().filter(|c| !c.is_empty()) else {
        let e = anyhow!("no authorization code");
        return unverified(&app, &headers, e.context(Shown("GitHub 没有返回授权码，请重新登录".into())));
    };
    let epoch = match sso_epoch(&app, "github") {
        Ok(epoch) => epoch,
        Err(e) => return sign_in_failed(&app, &headers, e),
    };
    let access = match exchange(&app, code).await {
        Ok(access) => access,
        Err(e) => return unverified(&app, &headers, e),
    };
    let (user, id) = match identify(&app, &access).await {
        Ok(user) => user,
        Err(e) => return sign_in_failed(&app, &headers, e),
    };
    let session = match issue_sso_session(&app, &headers, "github", &id, &epoch) {
        Ok(cookie) => cookie,
        Err(e) => return sign_in_failed(&app, &headers, e),
    };
    app.github_callbacks.succeeded();
    crate::notify::signed_in(&app, &format!("GitHub {user}"), client_ip(&app, &headers, peer.ip()));
    with_cookies(Redirect::to("/admin/nodes"), [clear_state(&app, &headers), session])
}

/// Redirects the browser back to the sign-in page with the reason, rather than
/// leaving a bare 401 at a callback URL offering no way forward. The reason is
/// the error's [`Shown`] message, the same rule `api::fail` applies.
fn sign_in_failed(app: &App, headers: &HeaderMap, e: anyhow::Error) -> Response {
    // A rejected sign-in must leave a server-side record; the browser sees only
    // the redirect.
    warn!("GitHub sign-in rejected: {e:#}");
    back_to_sign_in(app, headers, &e)
}

/// [`sign_in_failed`] for a callback refused before GitHub named an account:
/// anyone can send one, as often as they like, so it is logged through
/// [`App::github_callbacks`].
fn unverified(app: &App, headers: &HeaderMap, e: anyhow::Error) -> Response {
    app.github_callbacks.failed((), &e);
    back_to_sign_in(app, headers, &e)
}

fn back_to_sign_in(app: &App, headers: &HeaderMap, e: &anyhow::Error) -> Response {
    let reason = e.downcast_ref::<Shown>().map_or(crate::api::INTERNAL, |shown| shown.0.as_str());
    let cookie = failure_cookie(reason, app.secure_cookies(headers));
    with_cookies(Redirect::to("/admin/nodes"), [clear_state(app, headers), cookie])
}

/// Carries a failed sign-in's reason to the sign-in page, which reads it once
/// and deletes it. A query string would let any link print text of its choosing
/// in red on the panel's own sign-in page; a site on another domain cannot set a
/// cookie for this one. Readable by script, scoped to the panel, and
/// short-lived so a later visit does not show a stale reason. The panel deletes
/// it by writing the same name and Path.
fn failure_cookie(reason: &str, secure: bool) -> String {
    let mut cookie = format!("{FAILURE_COOKIE}={}; SameSite=Lax; Path=/admin; Max-Age=60", urlencode(reason));
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn clear_state(app: &App, headers: &HeaderMap) -> String {
    set_cookie(STATE_COOKIE, "", 0, app.secure_cookies(headers))
}

/// Attaches several `Set-Cookie` headers to one response. An array of header
/// tuples is unsuitable: axum applies those with `HeaderMap::insert`, so a
/// second `Set-Cookie` replaces the first. Empty entries are skipped.
pub fn with_cookies<const N: usize>(response: impl IntoResponse, cookies: [String; N]) -> Response {
    let mut response = response.into_response();
    for cookie in cookies {
        if cookie.is_empty() {
            continue;
        }
        match cookie.parse() {
            Ok(value) => {
                response.headers_mut().append(header::SET_COOKIE, value);
            }
            Err(e) => return fail(e),
        }
    }
    response
}

/// Percent-encodes everything outside the unreserved set, sufficient for
/// placing an arbitrary message in a cookie value or a query string.
fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// What a sign-in says when a request to GitHub fails: unanswered is the hub's
/// network, an answer that does not decode is GitHub's.
fn github_failed(e: reqwest::Error) -> anyhow::Error {
    let shown = if e.is_decode() {
        "GitHub 的回复无法识别，稍后重新登录"
    } else {
        "hub 连不上 GitHub，检查它的网络后重新登录"
    };
    anyhow::Error::from(e).context(Shown(shown.into()))
}

/// Exchanges the code for an access token. A failure here names no GitHub
/// account: a made-up code fails the same way.
async fn exchange(app: &App, code: &str) -> Result<String> {
    let (Some(id), Some(secret)) = (app.db.get("github_client_id"), app.db.get("github_client_secret"))
    else {
        refuse!("没有配置 GitHub 登录");
    };
    if !github_enabled(app) {
        refuse!("没有配置允许登录的 GitHub 账号 ID");
    }

    #[derive(Deserialize)]
    struct TokenResponse {
        access_token: Option<String>,
        error_description: Option<String>,
    }
    let token: TokenResponse = app
        .http
        .post("https://github.com/login/oauth/access_token")
        .header(header::ACCEPT, "application/json")
        .json(&serde_json::json!({"client_id": id, "client_secret": secret, "code": code}))
        .send()
        .await
        .map_err(github_failed)?
        .json()
        .await
        .map_err(github_failed)?;
    let Some(access) = token.access_token else {
        // Typically an expired code, or a client secret that no longer matches.
        let reason = token.error_description.unwrap_or_else(|| "no access token".into());
        return Err(anyhow!(reason)
            .context(Shown("GitHub 没有发放令牌，检查 Client Secret 是否正确后重新登录".into())));
    };
    Ok(access)
}

/// Checks the account `access` belongs to against the allow list, returning the
/// accepted login.
async fn identify(app: &App, access: &str) -> Result<(String, String)> {
    #[derive(Deserialize)]
    struct GithubUser {
        login: String,
        id: i64,
    }
    let response = app
        .http
        .get("https://api.github.com/user")
        .header(header::AUTHORIZATION, format!("Bearer {access}"))
        .header(header::USER_AGENT, "monitor-hub")
        .send()
        .await
        .map_err(github_failed)?;
    let status = response.status();
    let body = response.text().await.map_err(github_failed)?;
    // Decoding an error page into GithubUser would report "missing field login"
    // instead of GitHub's actual message.
    let user: GithubUser = serde_json::from_str(&body)
        .with_context(|| format!("user response ({status}): {}", body.chars().take(200).collect::<String>()))
        .context(Shown(format!("GitHub 没有返回用户信息（HTTP {}），重新登录再试", status.as_u16())))?;

    if !status.is_success() || user.id <= 0 {
        refuse!("GitHub 未返回有效的账号身份");
    }
    admit(app, &user.login, &user.id.to_string())?;
    info!("GitHub sign-in accepted for {}", user.login);
    Ok((user.login, user.id.to_string()))
}

/// Accepts an immutable ID expressly listed by an administrator, or a legacy
/// username still bound to the same account. No first-sign-in binding.
fn admit(app: &App, login: &str, account: &str) -> Result<()> {
    match app.db.allowed_github_account(&login.to_ascii_lowercase(), account)? {
        None => {
            // The list stays in the log and out of the reason, which the sign-in
            // page shows: any GitHub account can reach that page, and a reason
            // carrying the allow list would disclose the accounts worth phishing.
            let list = app.db.get("github_allowed_users").unwrap_or_default();
            warn!("GitHub user {login} is not on the allowed list {list:?}");
            refuse!("GitHub 用户 {login} 不在允许登录的名单里");
        }
        Some(bound) if bound != account => {
            warn!(
                "GitHub user {login} is account {account}, but the name first signed in as account {bound}"
            );
            refuse!(
                "GitHub 用户 {login} 已经不是第一次登录时的那个账号，请在允许名单中填写核验后的账号 ID"
            );
        }
        Some(_) => Ok(()),
    }
}

/// The GitHub account each listed login belonged to when it first signed in,
/// as `login:id` pairs. The list names logins, and a renamed or deleted
/// account leaves its login free for anyone to register.
pub const GITHUB_IDS: &str = "github_user_ids";

/// The logins of the allow list, in the case GitHub ignores.
pub fn allowed_logins(list: &str) -> Vec<String> {
    list.split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect()
}

pub(crate) fn github_id(entry: &str) -> Option<u64> {
    entry.strip_prefix("id:")?.parse::<u64>().ok().filter(|id| *id > 0)
}

pub fn bound_id<'a>(ids: &'a str, login: &str) -> Option<&'a str> {
    ids.split(',').filter_map(|pair| pair.split_once(':')).find(|(l, _)| *l == login).map(|(_, id)| id)
}

/// Keep legacy bindings only while their names are explicitly allowed.
pub fn keep_listed(ids: &str, list: &str) -> String {
    let allowed = allowed_logins(list);
    ids.split(',')
        .filter(|pair| pair.split_once(':').is_some_and(|(l, _)| allowed.iter().any(|a| a == l)))
        .collect::<Vec<_>>()
        .join(",")
}

/// Uses the transport peer by default. A proxy address is trusted only when
/// `origin_cdn_only` is enabled, the process has an attestation key, and the
/// proxy supplies a valid HMAC over its trusted client address. This prevents
/// caller-controlled forwarding headers from choosing a throttle identity.
pub fn proxy_ip_secret_from_env() -> Option<String> {
    let secret = std::env::var("MONITOR_TRUSTED_PROXY_SECRET").ok()?;
    if secret.is_empty() {
        return None;
    }
    if secret.trim().len() < 32 {
        warn!("MONITOR_TRUSTED_PROXY_SECRET must contain at least 32 bytes; forwarded client IP headers will be ignored");
        return None;
    }
    Some(secret)
}

fn trusted_proxy_ips() -> &'static [IpAddr] {
    static PROXIES: std::sync::OnceLock<Vec<IpAddr>> = std::sync::OnceLock::new();
    PROXIES.get_or_init(|| {
        std::env::var("MONITOR_TRUSTED_PROXY_IPS")
            .unwrap_or_default()
            .split(',')
            .filter_map(|part| part.trim().parse::<IpAddr>().ok().map(|ip| ip.to_canonical()))
            .collect()
    })
}

fn forwarded_client_ip(headers: &HeaderMap, trusted: &[IpAddr]) -> Option<IpAddr> {
    if let Some(ip) = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(entry)
        .map(|ip| ip.to_canonical())
        .filter(|ip| !trusted.contains(ip))
    {
        return Some(ip);
    }
    let chain: Vec<IpAddr> = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|line| line.split(','))
        .filter_map(entry)
        .map(|ip| ip.to_canonical())
        .collect();
    chain.into_iter().rev().find(|ip| !trusted.contains(ip))
}

fn proxy_ip_attestation_message(prefix: &str, ip: IpAddr) -> String {
    format!("{prefix}:{}", ip.to_canonical())
}

#[cfg(test)]
fn proxy_client_ip_signature_v2(secret: &str, ip: IpAddr) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hex::encode(hmac::sign(&key, proxy_ip_attestation_message("rustprobe-client-ip-v1", ip).as_bytes()).as_ref())
}

#[cfg(test)]
fn proxy_client_ip_signature(secret: &str, ip: IpAddr) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hex::encode(hmac::sign(&key, proxy_ip_attestation_message("lee-probe-client-ip-v1", ip).as_bytes()).as_ref())
}

fn verify_attested_header_pair(
    headers: &HeaderMap,
    ip_header: &str,
    sig_header: &str,
    domain_sep: &str,
    expected_secret: &str,
) -> Option<IpAddr> {
    let mut ip_values = headers.get_all(ip_header).iter();
    let client_ip = ip_values
        .next()?
        .to_str()
        .ok()?
        .trim()
        .parse::<IpAddr>()
        .ok()?
        .to_canonical();
    if ip_values.next().is_some() {
        return None;
    }

    let mut signature_values = headers.get_all(sig_header).iter();
    let signature = signature_values.next()?.to_str().ok()?.trim();
    if signature_values.next().is_some()
        || signature.len() != 64
        || !signature.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }
    let signature = hex::decode(signature).ok()?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, expected_secret.as_bytes());
    hmac::verify(
        &key,
        proxy_ip_attestation_message(domain_sep, client_ip).as_bytes(),
        &signature,
    )
    .ok()?;
    Some(client_ip)
}

fn proxy_client_ip(headers: &HeaderMap, expected_secret: &str) -> Option<IpAddr> {
    let has_new = headers.contains_key("x-rustprobe-client-ip")
        || headers.contains_key("x-rustprobe-client-ip-signature");
    let has_legacy = headers.contains_key("x-lee-probe-client-ip")
        || headers.contains_key("x-lee-probe-client-ip-signature");
    // Fail closed if both new and legacy attestation headers appear on the same request.
    if has_new && has_legacy {
        return None;
    }
    if has_new {
        return verify_attested_header_pair(
            headers,
            "x-rustprobe-client-ip",
            "x-rustprobe-client-ip-signature",
            "rustprobe-client-ip-v1",
            expected_secret,
        );
    }
    verify_attested_header_pair(
        headers,
        "x-lee-probe-client-ip",
        "x-lee-probe-client-ip-signature",
        "lee-probe-client-ip-v1",
        expected_secret,
    )
}

pub fn client_ip(app: &crate::App, headers: &HeaderMap, peer: IpAddr) -> IpAddr {
    let peer = peer.to_canonical();
    if app.db.get("origin_cdn_only").as_deref() == Some("on") {
        if let Some(secret) = app.proxy_ip_secret.as_deref() {
            if let Some(ip) = proxy_client_ip(headers, secret) {
                return ip;
            }
        }
    }
    let trusted = trusted_proxy_ips();
    if !trusted.is_empty() && trusted.contains(&peer) {
        if let Some(ip) = forwarded_client_ip(headers, trusted) {
            return ip;
        }
    }
    peer
}

/// One entry of a forwarding header. Some proxies, Azure's gateways among
/// them, add the port: `1.2.3.4:5678`, `[2001:db8::1]:443`. Unparsed, such an
/// entry would fall back to the proxy's address, one throttle key for every
/// visitor.
fn entry(v: &str) -> Option<IpAddr> {
    let v = v.trim();
    v.parse()
        .ok()
        .or_else(|| v.parse::<std::net::SocketAddr>().ok().map(|s| s.ip()))
        .or_else(|| v.strip_prefix('[')?.strip_suffix(']')?.parse().ok())
}

/// The public addresses written in a header, in order, however many lines and
/// commas it spans. Private and unparseable entries are passed over.
fn written<'a>(headers: &'a HeaderMap, name: &str) -> impl Iterator<Item = IpAddr> + 'a {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(entry)
        .map(|ip| ip.to_canonical())
        .filter(|ip| crate::agent_ws::public(*ip))
}

/// Where a node's connection came from: its exit on the panel, and the address
/// its country falls back to. Called only once the node's token has checked out.
///
/// What a proxy in front of the hub says, believed: `CF-Connecting-IP` if there
/// is one, else the first public address in `X-Forwarded-For`.
///
/// That would be no way to read a throttle's key, which anyone can write to
/// lock others out or to slip past a lockout. Here a forged value costs the
/// forger only a wrong address beside their own node: a token holder reports
/// any public address of its own in the hello already, and the country lookup
/// follows what was believed, as it did for `CF-Connecting-IP`.
pub fn node_ip(app: &crate::App, headers: &HeaderMap, peer: IpAddr) -> IpAddr {
    let written_by_proxy = written(headers, "cf-connecting-ip").next();
    written_by_proxy
        .or_else(|| written(headers, "x-forwarded-for").next())
        .unwrap_or_else(|| client_ip(app, headers, peer))
}

pub(crate) fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    let ha = Sha256::digest(a);
    let hb = Sha256::digest(b);
    let diff_len = u8::from(a.len() != b.len());
    ha.iter().zip(hb.iter()).fold(diff_len, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ---- TOTP 2FA (RFC 6238, HMAC-SHA1, 6 digits, 30s step) ----

const B32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

pub fn totp_enabled(app: &App) -> bool {
    app.db.get(TOTP_SECRET).is_some_and(|s| !s.is_empty())
}

pub(crate) fn base32_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 8).div_ceil(5));
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &b in bytes {
        buf = (buf << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(B32_ALPHABET[((buf >> bits) & 0x1f) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(B32_ALPHABET[((buf << (5 - bits)) & 0x1f) as usize] as char);
    }
    out
}

pub(crate) fn base32_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 5 / 8);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for ch in input.bytes() {
        if matches!(ch, b' ' | b'-' | b'=' | b'\t' | b'\r' | b'\n') {
            continue;
        }
        let val = match ch.to_ascii_uppercase() {
            c @ b'A'..=b'Z' => u32::from(c - b'A'),
            c @ b'2'..=b'7' => u32::from(c - b'2' + 26),
            _ => return None,
        };
        buf = (buf << 5) | val;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    (!out.is_empty()).then_some(out)
}

pub(crate) fn totp_at(secret: &[u8], counter: u64) -> u32 {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret);
    let tag = ring::hmac::sign(&key, &counter.to_be_bytes());
    let mac = tag.as_ref();
    let offset = (mac[19] & 0x0f) as usize;
    let bin = u32::from_be_bytes([
        mac[offset] & 0x7f,
        mac[offset + 1],
        mac[offset + 2],
        mac[offset + 3],
    ]);
    bin % 1_000_000
}

pub(crate) fn verify_totp_step(
    secret: &[u8],
    code_str: &str,
    now_secs: i64,
    last_used_step: Option<u64>,
) -> Option<u64> {
    let cleaned: String = code_str.chars().filter(|c| !c.is_whitespace() && *c != '-').collect();
    if cleaned.len() != 6 || !cleaned.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let Ok(code) = cleaned.parse::<u32>() else {
        return None;
    };
    let step = now_secs.max(0) as u64 / 30;
    let mut matched: Option<u64> = None;
    for delta in [-1i64, 0, 1] {
        if let Some(c) = step.checked_add_signed(delta) {
            if totp_at(secret, c) == code && last_used_step.is_none_or(|last| c > last) {
                matched = Some(c);
            }
        }
    }
    matched
}

pub(crate) fn verify_totp(secret: &[u8], code_str: &str, now_secs: i64) -> bool {
    verify_totp_step(secret, code_str, now_secs, None).is_some()
}

fn normalize_recovery_code(raw: &str) -> Option<String> {
    let norm: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    // Accept both legacy 8-char (40-bit) and upgraded 16-char (80-bit) recovery codes.
    (matches!(norm.len(), 8 | 16) && norm.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(norm)
}

fn generate_recovery_codes() -> (Vec<String>, String) {
    let mut codes = Vec::with_capacity(8);
    let mut hashes = Vec::with_capacity(8);
    for _ in 0..8 {
        let bytes = rand::random::<[u8; 16]>();
        let mut plain = String::with_capacity(19);
        let mut raw = String::with_capacity(16);
        for (i, &b) in bytes.iter().enumerate() {
            if i > 0 && i % 4 == 0 {
                plain.push('-');
            }
            let ch = RECOVERY_ALPHABET[(b & 0x1f) as usize] as char;
            plain.push(ch);
            raw.push(ch);
        }
        hashes.push(sha256(&raw));
        codes.push(plain);
    }
    (codes, hashes.join(","))
}

fn consume_recovery_code(app: &App, raw: &str) -> Result<bool> {
    let Some(norm) = normalize_recovery_code(raw) else {
        return Ok(false);
    };
    // Serialize read-match-write so concurrent logins cannot consume the same single-use code twice.
    let _guard = crate::db::lock(&app.totp_step_lock);
    let Some(stored) = app.db.get(TOTP_RECOVERY).filter(|s| !s.is_empty()) else {
        return Ok(false);
    };
    let target = sha256(&norm);
    let mut remaining = Vec::new();
    let mut matched = false;
    for entry in stored.split(',').filter(|s| !s.is_empty()) {
        if !matched && constant_eq(entry.as_bytes(), target.as_bytes()) {
            matched = true;
        } else {
            remaining.push(entry);
        }
    }
    if matched {
        app.db.set(TOTP_RECOVERY, &remaining.join(","))?;
    }
    Ok(matched)
}

pub async fn totp_setup(_: Admin, State(app): State<crate::Shared>) -> Response {
    let raw = rand::random::<[u8; 20]>();
    let secret = base32_encode(&raw);
    let issuer = app
        .db
        .get("site_name")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "RustProbe".to_owned());
    let issuer_enc = urlencode(&issuer);
    let otpauth_url = format!(
        "otpauth://totp/{issuer_enc}:admin?secret={secret}&issuer={issuer_enc}&algorithm=SHA1&digits=6&period=30"
    );
    Json(serde_json::json!({
        "secret": secret,
        "otpauth_url": otpauth_url,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct TotpEnableBody {
    pub secret: String,
    pub code: String,
}

pub async fn totp_enable(
    _: Admin,
    State(app): State<crate::Shared>,
    Json(body): Json<TotpEnableBody>,
) -> Response {
    let Some(secret_bytes) = base32_decode(&body.secret).filter(|b| (10..=64).contains(&b.len())) else {
        return answer(StatusCode::BAD_REQUEST, "TOTP 密钥格式不正确");
    };
    if !verify_totp(&secret_bytes, &body.code, Utc::now().timestamp()) {
        return answer(StatusCode::BAD_REQUEST, "动态口令校验未通过，请确认设备时间同步后重试");
    }
    let canonical = base32_encode(&secret_bytes);
    let (recovery_codes, recovery_hashes) = generate_recovery_codes();
    let _step_guard = crate::db::lock(&app.totp_step_lock);
    if let Err(e) = app
        .db
        .set(TOTP_SECRET, &canonical)
        .and_then(|()| app.db.set(TOTP_RECOVERY, &recovery_hashes))
        .and_then(|()| app.db.set(TOTP_LAST_STEP, ""))
    {
        return fail(e);
    }
    Json(serde_json::json!({
        "ok": true,
        "recovery_codes": recovery_codes,
    }))
    .into_response()
}

pub async fn totp_disable(_: Admin, State(app): State<crate::Shared>) -> Response {
    let _step_guard = crate::db::lock(&app.totp_step_lock);
    if let Err(e) = app
        .db
        .set(TOTP_SECRET, "")
        .and_then(|()| app.db.set(TOTP_RECOVERY, ""))
        .and_then(|()| app.db.set(TOTP_LAST_STEP, ""))
    {
        return fail(e);
    }
    Json(serde_json::json!({ "ok": true })).into_response()
}

// ---- WebAuthn Passkeys (ES256 / Ed25519, zero external WebAuthn crate) ----

const CHALLENGE_TTL: Duration = Duration::from_secs(300);
const MAX_CHALLENGES: usize = 1024;
const MAX_REGISTER_CHALLENGES: usize = 64;
const WEBAUTHN_USER_ID: &[u8; 16] = b"lee-probe-admin!";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ChallengeKind {
    Register,
    Login,
}

#[derive(PartialEq, Eq)]
struct PasskeyOrigin {
    rp_id: String,
    origin: String,
}

#[derive(Default)]
pub struct Challenges {
    register: ChallengePool,
    login: ChallengePool,
}

type ChallengePool = Mutex<HashMap<String, (PasskeyOrigin, Instant)>>;

impl Challenges {
    fn pool(&self, kind: ChallengeKind) -> (&ChallengePool, usize) {
        match kind {
            ChallengeKind::Register => (&self.register, MAX_REGISTER_CHALLENGES),
            ChallengeKind::Login => (&self.login, MAX_CHALLENGES),
        }
    }

    fn issue(&self, kind: ChallengeKind, origin: PasskeyOrigin) -> String {
        let token = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
        let (pool, capacity) = self.pool(kind);
        let mut map = crate::db::lock(pool);
        if map.len() >= capacity {
            map.retain(|_, (_, since)| since.elapsed() < CHALLENGE_TTL);
            if map.len() >= capacity {
                if let Some(oldest) = map.iter().min_by_key(|(_, (_, since))| *since).map(|(k, _)| k.clone()) {
                    map.remove(&oldest);
                }
            }
        }
        map.insert(token.clone(), (origin, Instant::now()));
        token
    }

    fn take(&self, challenge: &str, expected: ChallengeKind) -> Option<PasskeyOrigin> {
        let (pool, _) = self.pool(expected);
        let (origin, since) = crate::db::lock(pool).remove(challenge)?;
        (since.elapsed() < CHALLENGE_TTL).then_some(origin)
    }
}

fn host_without_port(raw: &str) -> Option<&str> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Some(rest) = raw.strip_prefix('[') {
        let (v6, _) = rest.split_once(']')?;
        return (!v6.is_empty()).then_some(v6);
    }
    let host = match raw.rsplit_once(':') {
        Some((h, port)) if !h.contains(':') && port.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => raw,
    };
    (!host.is_empty()).then_some(host)
}

fn configured_site(app: &App) -> Option<String> {
    let cli = app.site.trim().trim_end_matches('/');
    if !cli.is_empty() {
        return Some(cli.to_owned());
    }
    app.db
        .get("site_url")
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty())
}

fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || matches!(host, "127.0.0.1" | "::1")
}

fn resolve_passkey_origin(app: &App, headers: &HeaderMap) -> Result<PasskeyOrigin> {
    let configured = configured_site(app);
    let trusted = configured.is_some();
    let origin = configured.unwrap_or_else(|| {
        let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("localhost");
        let scheme = if app.secure_cookies(headers) { "https" } else { "http" };
        format!("{scheme}://{host}")
    });
    let url = reqwest::Url::parse(&origin).context(Shown("通行密钥站点地址无效".into()))?;
    if !url.username().is_empty() || url.password().is_some() || url.path() != "/"
        || url.query().is_some() || url.fragment().is_some()
    {
        refuse!("通行密钥站点地址只能包含协议、主机和端口");
    }
    let Some(host) = url.host_str() else { refuse!("通行密钥站点地址缺少主机") };
    let rp_id = host.trim_start_matches('[').trim_end_matches(']').to_owned();
    let local = is_loopback_host(&rp_id);
    if !trusted && !local {
        refuse!("生产环境启用通行密钥前，请配置 HTTPS 站点地址（site_url / --site）");
    }
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        refuse!("WebAuthn 通行密钥要求通过 HTTPS 访问");
    }
    Ok(PasskeyOrigin { rp_id, origin: url.origin().ascii_serialization() })
}

fn b64url_decode(raw: &str) -> Result<Vec<u8>> {
    let norm: String = raw
        .trim()
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '+' => '-',
            '/' => '_',
            other => other,
        })
        .collect();
    URL_SAFE_NO_PAD.decode(norm.as_bytes()).map_err(|e| anyhow!("invalid base64url: {e}"))
}

fn verify_client_data(
    client_data_bytes: &[u8],
    challenges: &Challenges,
    expected_kind: ChallengeKind,
) -> Result<(String, [u8; 32])> {
    #[derive(Deserialize)]
    struct ClientData {
        #[serde(rename = "type")]
        kind: String,
        challenge: String,
        origin: String,
        #[serde(default, rename = "crossOrigin")]
        cross_origin: bool,
        #[serde(rename = "topOrigin")]
        top_origin: Option<String>,
    }
    let want_type = match expected_kind {
        ChallengeKind::Register => "webauthn.create",
        ChallengeKind::Login => "webauthn.get",
    };
    let parsed: ClientData = serde_json::from_slice(client_data_bytes)
        .context("malformed clientDataJSON")
        .context(Shown("浏览器返回的通行密钥数据格式无效".into()))?;
    if parsed.kind != want_type {
        refuse!("通行密钥操作类型不匹配");
    }
    let challenge_bytes = b64url_decode(&parsed.challenge)
        .context(Shown("通行密钥挑战码格式无效".into()))?;
    let canonical_challenge = URL_SAFE_NO_PAD.encode(&challenge_bytes);
    let Some(expected) = challenges.take(&canonical_challenge, expected_kind) else {
        refuse!("验证挑战已过期或已被使用，请重试");
    };
    if parsed.cross_origin || parsed.top_origin.is_some() || parsed.origin != expected.origin {
        refuse!("通行密钥来源必须与当前站点的协议、主机及端口一致");
    }
    let hash: [u8; 32] = Sha256::digest(client_data_bytes).into();
    Ok((expected.rp_id, hash))
}

fn verify_auth_data_header(auth_data: &[u8], rp_id: &str) -> Result<(u8, i64)> {
    if auth_data.len() < 37 {
        refuse!("通行密钥认证器数据长度不足");
    }
    let expected_rp_hash = Sha256::digest(rp_id.as_bytes());
    if !constant_eq(&auth_data[..32], expected_rp_hash.as_slice()) {
        refuse!("通行密钥 RP ID 与当前站点域名不匹配");
    }
    let flags = auth_data[32];
    if flags & 0x01 == 0 {
        refuse!("认证器未确认用户在场（UP 标志缺失）");
    }
    if flags & 0x04 == 0 {
        refuse!("认证器未完成用户验证（UV 标志缺失）。请使用 PIN、指纹或其他支持验证的设备。");
    }
    let sign_count = i64::from(u32::from_be_bytes([
        auth_data[33],
        auth_data[34],
        auth_data[35],
        auth_data[36],
    ]));
    Ok((flags, sign_count))
}

#[derive(Debug)]
enum CborVal<'a> {
    Int(i128),
    Bytes(&'a [u8]),
    Text(&'a str),
    Map(Vec<(CborVal<'a>, CborVal<'a>)>),
    Other,
}

struct CborReader<'a>(&'a [u8]);

impl<'a> CborReader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.0.len() < n {
            return None;
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Some(head)
    }

    fn read_head(&mut self) -> Option<(u8, u64)> {
        let first = *self.take(1)?.first()?;
        let major = first >> 5;
        let info = first & 0x1f;
        let arg = match info {
            0..=23 => u64::from(info),
            24 => u64::from(*self.take(1)?.first()?),
            25 => {
                let b = self.take(2)?;
                u64::from(u16::from_be_bytes([b[0], b[1]]))
            }
            26 => {
                let b = self.take(4)?;
                u64::from(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
            }
            27 => {
                let b = self.take(8)?;
                u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
            }
            _ => return None,
        };
        Some((major, arg))
    }

    fn read_val(&mut self, depth: u8) -> Option<CborVal<'a>> {
        if depth > 8 {
            return None;
        }
        let (major, arg) = self.read_head()?;
        match major {
            0 => Some(CborVal::Int(i128::from(arg))),
            1 => Some(CborVal::Int(-1i128 - i128::from(arg))),
            2 => {
                let len = usize::try_from(arg).ok()?;
                Some(CborVal::Bytes(self.take(len)?))
            }
            3 => {
                let len = usize::try_from(arg).ok()?;
                let s = std::str::from_utf8(self.take(len)?).ok()?;
                Some(CborVal::Text(s))
            }
            4 => {
                let len = usize::try_from(arg).ok().filter(|&n| n <= 256)?;
                for _ in 0..len {
                    self.read_val(depth + 1)?;
                }
                Some(CborVal::Other)
            }
            5 => {
                let len = usize::try_from(arg).ok().filter(|&n| n <= 256)?;
                let mut entries = Vec::with_capacity(len);
                for _ in 0..len {
                    let k = self.read_val(depth + 1)?;
                    let v = self.read_val(depth + 1)?;
                    entries.push((k, v));
                }
                Some(CborVal::Map(entries))
            }
            6 => self.read_val(depth + 1),
            7 => Some(CborVal::Other),
            _ => None,
        }
    }
}

fn cbor_map_int<'a>(entries: &'a [(CborVal<'a>, CborVal<'a>)], key: i128) -> Option<&'a CborVal<'a>> {
    entries.iter().find_map(|(k, v)| match k {
        CborVal::Int(i) if *i == key => Some(v),
        _ => None,
    })
}

fn parse_cose_public_key(cbor_bytes: &[u8]) -> Result<(i64, Vec<u8>)> {
    let mut reader = CborReader(cbor_bytes);
    let Some(CborVal::Map(entries)) = reader.read_val(0) else {
        refuse!("无法解析认证器 COSE 公钥结构");
    };
    let Some(CborVal::Int(alg)) = cbor_map_int(&entries, 3) else {
        refuse!("COSE 公钥缺少算法标识");
    };
    match alg {
        -7 => {
            let kty = cbor_map_int(&entries, 1);
            let crv = cbor_map_int(&entries, -1);
            if !matches!((kty, crv), (Some(CborVal::Int(2)), Some(CborVal::Int(1)))) {
                refuse!("ES256 通行密钥曲线参数不匹配");
            }
            let (Some(CborVal::Bytes(x)), Some(CborVal::Bytes(y))) =
                (cbor_map_int(&entries, -2), cbor_map_int(&entries, -3))
            else {
                refuse!("ES256 通行密钥缺少坐标点");
            };
            if x.len() != 32 || y.len() != 32 {
                refuse!("ES256 公钥坐标长度无效");
            }
            let mut uncompressed = Vec::with_capacity(65);
            uncompressed.push(0x04);
            uncompressed.extend_from_slice(x);
            uncompressed.extend_from_slice(y);
            Ok((-7, uncompressed))
        }
        -8 => {
            let kty = cbor_map_int(&entries, 1);
            let crv = cbor_map_int(&entries, -1);
            if !matches!((kty, crv), (Some(CborVal::Int(1)), Some(CborVal::Int(6)))) {
                refuse!("Ed25519 通行密钥曲线参数不匹配");
            }
            let Some(CborVal::Bytes(x)) = cbor_map_int(&entries, -2) else {
                refuse!("Ed25519 通行密钥缺少公钥字节");
            };
            if x.len() != 32 {
                refuse!("Ed25519 公钥长度无效");
            }
            Ok((-8, x.to_vec()))
        }
        other => refuse!("暂不支持该通行密钥算法（COSE alg {other}），请使用 ES256 或 Ed25519"),
    }
}

fn parse_spki_public_key(alg: i64, spki: &[u8]) -> Result<(i64, Vec<u8>)> {
    match alg {
        -7 => {
            if spki.len() == 65 && spki[0] == 0x04 {
                return Ok((-7, spki.to_vec()));
            }
            // P-256 OID: 1.2.840.10045.3.1.7 (2a 86 48 ce 3d 03 01 07)
            let has_p256_oid =
                spki.windows(8).any(|w| w == [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]);
            if spki.len() >= 68 && has_p256_oid && spki[spki.len() - 66] == 0x00 && spki[spki.len() - 65] == 0x04 {
                return Ok((-7, spki[spki.len() - 65..].to_vec()));
            }
            refuse!("无法解析 ES256 SPKI 公钥");
        }
        -8 => {
            if spki.len() == 32 {
                return Ok((-8, spki.to_vec()));
            }
            // Ed25519 OID: 1.3.101.112 (2b 65 70)
            let has_ed25519_oid = spki.windows(3).any(|w| w == [0x2b, 0x65, 0x70]);
            if spki.len() >= 35 && has_ed25519_oid && spki[spki.len() - 33] == 0x00 {
                return Ok((-8, spki[spki.len() - 32..].to_vec()));
            }
            refuse!("无法解析 Ed25519 SPKI 公钥");
        }
        other => refuse!("暂不支持该通行密钥算法（alg {other}）"),
    }
}

fn parse_attestation_auth_data(att_obj: &[u8]) -> Result<Vec<u8>> {
    let mut reader = CborReader(att_obj);
    let Some(CborVal::Map(entries)) = reader.read_val(0) else {
        refuse!("无法解析 attestationObject CBOR 数据");
    };
    let auth_data = entries.iter().find_map(|(k, v)| match (k, v) {
        (CborVal::Text("authData"), CborVal::Bytes(b)) => Some(*b),
        _ => None,
    });
    let Some(bytes) = auth_data else {
        refuse!("attestationObject 缺少 authData");
    };
    Ok(bytes.to_vec())
}

fn verify_passkey_signature(alg: i64, public_key: &[u8], signed_data: &[u8], sig: &[u8]) -> bool {
    match alg {
        -7 => ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_ASN1, public_key)
            .verify(signed_data, sig)
            .is_ok(),
        -8 => ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
            .verify(signed_data, sig)
            .is_ok(),
        _ => false,
    }
}

pub async fn passkey_register_start(
    _: Admin,
    State(app): State<crate::Shared>,
    headers: HeaderMap,
) -> Response {
    let origin = match resolve_passkey_origin(&app, &headers) {
        Ok(origin) => origin,
        Err(e) => return fail(e),
    };
    let rp_name = app
        .db
        .get("site_name")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "RustProbe".to_owned());
    let exclude = match app.db.passkey_cred_ids() {
        Ok(list) => list,
        Err(e) => return fail(e),
    };
    let rp_id = origin.rp_id.clone();
    let challenge = app.challenges.issue(ChallengeKind::Register, origin);
    Json(serde_json::json!({
        "challenge": challenge,
        "rp_id": rp_id,
        "rp_name": rp_name,
        "user_id": URL_SAFE_NO_PAD.encode(WEBAUTHN_USER_ID),
        "user_name": "admin",
        "exclude_credentials": exclude,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct PasskeyRegisterFinishBody {
    #[serde(default)]
    pub name: String,
    pub credential_id: String,
    pub client_data_json: String,
    #[serde(default)]
    pub attestation_object: Option<String>,
    #[serde(default, alias = "public_key_spki")]
    pub public_key: Option<String>,
    #[serde(default, alias = "alg")]
    pub public_key_alg: Option<i64>,
    #[serde(default)]
    pub authenticator_data: Option<String>,
}

fn finish_passkey_registration(app: &App, body: PasskeyRegisterFinishBody) -> Result<i64> {
    let name = crate::db::reported_text(body.name.trim(), 64);
    let name = if name.is_empty() { "Passkey".to_owned() } else { name };

    let cred_bytes = b64url_decode(&body.credential_id).context(Shown("凭据 ID 格式无效".into()))?;
    if cred_bytes.is_empty() || cred_bytes.len() > 1024 {
        refuse!("凭据 ID 长度无效");
    }
    let canonical_cred_id = URL_SAFE_NO_PAD.encode(&cred_bytes);

    let client_bytes =
        b64url_decode(&body.client_data_json).context(Shown("clientDataJSON 编码无效".into()))?;
    let (rp_id, _client_hash) =
        verify_client_data(&client_bytes, &app.challenges, ChallengeKind::Register)?;

    let auth_data = if let Some(att_b64) = body.attestation_object.as_deref().filter(|s| !s.is_empty()) {
        let att_bytes = b64url_decode(att_b64).context(Shown("attestationObject 编码无效".into()))?;
        parse_attestation_auth_data(&att_bytes)?
    } else if let Some(ad_b64) = body.authenticator_data.as_deref().filter(|s| !s.is_empty()) {
        b64url_decode(ad_b64).context(Shown("authenticatorData 编码无效".into()))?
    } else {
        refuse!("缺少 attestationObject 或 authenticatorData");
    };

    let (flags, sign_count) = verify_auth_data_header(&auth_data, &rp_id)?;

    // Prefer extracting from attested credential data in authData when present,
    // with SPKI DER fallback for callers sending response.getPublicKey().
    let (alg, pubkey) = if flags & 0x40 != 0 && auth_data.len() >= 55 {
        let cred_len = usize::from(u16::from_be_bytes([auth_data[53], auth_data[54]]));
        let cose_offset = 55usize.saturating_add(cred_len);
        if auth_data.len() <= cose_offset {
            refuse!("认证器凭据数据截断");
        }
        if &auth_data[55..cose_offset] != cred_bytes.as_slice() {
            refuse!("凭据 ID 与认证器签名数据不一致");
        }
        match parse_cose_public_key(&auth_data[cose_offset..]) {
            Ok(pair) => pair,
            Err(cose_err) => {
                if let (Some(pk_b64), Some(alg)) = (body.public_key.as_deref(), body.public_key_alg) {
                    let spki = b64url_decode(pk_b64).context(Shown("SPKI 公钥编码无效".into()))?;
                    parse_spki_public_key(alg, &spki)?
                } else {
                    return Err(cose_err);
                }
            }
        }
    } else if let (Some(pk_b64), Some(alg)) = (body.public_key.as_deref(), body.public_key_alg) {
        let spki = b64url_decode(pk_b64).context(Shown("SPKI 公钥编码无效".into()))?;
        parse_spki_public_key(alg, &spki)?
    } else {
        refuse!("认证器未返回凭据公钥数据");
    };

    app.db.insert_passkey(&name, &canonical_cred_id, alg, &pubkey, sign_count)
}

pub async fn passkey_register_finish(
    _: Admin,
    State(app): State<crate::Shared>,
    Json(body): Json<PasskeyRegisterFinishBody>,
) -> Response {
    match finish_passkey_registration(&app, body) {
        Ok(id) => Json(serde_json::json!({ "ok": true, "id": id })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn list_passkeys(_: Admin, State(app): State<crate::Shared>) -> Response {
    match app.db.passkeys() {
        Ok(passkeys) => Json(serde_json::json!({ "passkeys": passkeys })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn delete_passkey(
    _: Admin,
    State(app): State<crate::Shared>,
    Path(id): Path<i64>,
) -> Response {
    match app.db.delete_passkey(id) {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => answer(StatusCode::NOT_FOUND, "Passkey 不存在"),
        Err(e) => fail(e),
    }
}

pub async fn passkey_login_start(
    State(app): State<crate::Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
) -> Response {
    static PASSKEY_START_RATE: std::sync::OnceLock<Throttle> = std::sync::OnceLock::new();
    let ip = client_ip(&app, &headers, peer.ip());
    if !PASSKEY_START_RATE.get_or_init(Default::default).allow_burst(ip, 20, Duration::from_secs(60)) {
        return answer(StatusCode::TOO_MANY_REQUESTS, "请求通行密钥登录过于频繁，请稍后再试");
    }
    if !app.db.has_passkeys() {
        return answer(StatusCode::PRECONDITION_FAILED, "没有注册通行密钥");
    }
    let origin = match resolve_passkey_origin(&app, &headers) {
        Ok(origin) => origin,
        Err(e) => return fail(e),
    };
    let allow_credentials = match app.db.passkey_cred_ids() {
        Ok(list) => list,
        Err(e) => return fail(e),
    };
    let rp_id = origin.rp_id.clone();
    let challenge = app.challenges.issue(ChallengeKind::Login, origin);
    Json(serde_json::json!({
        "challenge": challenge,
        "rp_id": rp_id,
        "allow_credentials": allow_credentials,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct PasskeyLoginFinishBody {
    pub credential_id: String,
    pub authenticator_data: String,
    pub client_data_json: String,
    pub signature: String,
}

fn verify_passkey_login(app: &App, body: &PasskeyLoginFinishBody) -> Result<(crate::db::PasskeyRecord, i64)> {
    let cred_bytes = b64url_decode(&body.credential_id).context(Shown("凭据 ID 格式无效".into()))?;
    let canonical_cred_id = URL_SAFE_NO_PAD.encode(&cred_bytes);
    let client_bytes =
        b64url_decode(&body.client_data_json).context(Shown("clientDataJSON 编码无效".into()))?;
    let auth_data =
        b64url_decode(&body.authenticator_data).context(Shown("authenticatorData 编码无效".into()))?;
    let signature = b64url_decode(&body.signature).context(Shown("签名编码无效".into()))?;

    let (rp_id, client_hash) = verify_client_data(&client_bytes, &app.challenges, ChallengeKind::Login)?;
    let (_flags, new_sign_count) = verify_auth_data_header(&auth_data, &rp_id)?;

    let Some(record) = app.db.passkey_by_cred_id(&canonical_cred_id)? else {
        refuse!("未找到匹配的 Passkey 凭据");
    };

    let mut signed_data = Vec::with_capacity(auth_data.len() + client_hash.len());
    signed_data.extend_from_slice(&auth_data);
    signed_data.extend_from_slice(&client_hash);

    if !verify_passkey_signature(record.alg, &record.public_key, &signed_data, &signature) {
        refuse!("Passkey 签名校验失败");
    }
    if (record.sign_count > 0 || new_sign_count > 0) && new_sign_count <= record.sign_count {
        warn!(
            "passkey {} ({}) sign_count did not advance ({} -> {}), rejecting possible cloned authenticator",
            record.id, record.name, record.sign_count, new_sign_count
        );
        refuse!("安全密钥签名计数器异常，疑似克隆凭据，已拒绝登录");
    }
    Ok((record, new_sign_count))
}

pub async fn passkey_login_finish(
    State(app): State<crate::Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<PasskeyLoginFinishBody>,
) -> Response {
    let ip = client_ip(&app, &headers, peer.ip());
    if app.throttle.locked(ip) {
        return answer(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，稍后再试");
    }

    let (key, sign_count) = match verify_passkey_login(&app, &body) {
        Ok(key) => key,
        Err(e) => {
            app.throttle.record_failure(ip);
            let msg = e.downcast_ref::<Shown>().map_or("Passkey 验证失败", |s| s.0.as_str());
            return answer(StatusCode::UNAUTHORIZED, msg);
        }
    };

    let (token, expires) = new_session();
    match app.db.create_passkey_session(&sha256(&token), expires, key.id, &key.public_key, sign_count) {
        Ok(true) => {
            app.throttle.clear(ip);
            crate::notify::signed_in(&app, &format!("Passkey ({})", key.name), ip);
            with_cookies(Json(serde_json::json!({ "ok": true })), [session_cookie(&app, &headers, &token)])
        }
        Ok(false) => answer(StatusCode::UNAUTHORIZED, "Passkey 已变化，请重新登录"),
        Err(e) => fail(e),
    }
}

// ---- Generic OIDC / OAuth2 Single Sign-On ----

const OIDC_LIMIT: usize = 64 * 1024;

pub fn oidc_enabled(app: &App) -> bool {
    ["oidc_issuer", "oidc_client_id", "oidc_client_secret"]
        .into_iter()
        .all(|k| app.db.get(k).is_some_and(|v| !v.trim().is_empty()))
        && app.db.get("oidc_admin_subjects").is_some_and(|list| {
            list.split(',').map(str::trim).any(|subject| !subject.is_empty())
        })
}

pub fn oidc_name(app: &App) -> String {
    app.db.get("oidc_name").filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "SSO 单点登录".to_owned())
}

pub(crate) fn oidc_issuer_url(raw: &str) -> Option<reqwest::Url> {
    let url = crate::egress::public_https_url(raw)?;
    (url.query().is_none() && url.fragment().is_none()).then_some(url)
}

fn oidc_redirect_uri(app: &App, headers: &HeaderMap) -> Result<String> {
    if let Some(site) = configured_site(app) {
        let url = reqwest::Url::parse(&site)?;
        if url.scheme() != "https" && !url.host_str().is_some_and(is_loopback_host) {
            refuse!("生产环境下的 OIDC 回调要求 HTTPS");
        }
        return Ok(format!("{site}/api/auth/oidc/callback"));
    }
    let raw_host = headers.get(header::HOST).and_then(|v| v.to_str().ok())
        .map(str::trim).filter(|h| !h.is_empty()).unwrap_or("localhost");
    let Some(host) = host_without_port(raw_host) else {
        refuse!("请求 Host 头格式无效");
    };
    if !is_loopback_host(host) {
        refuse!("生产环境启用 OIDC 前，请先配置 HTTPS 站点地址");
    }
    let scheme = if app.secure_cookies(headers) { "https" } else { "http" };
    Ok(format!("{scheme}://{raw_host}/api/auth/oidc/callback"))
}

#[derive(Clone, Deserialize)]
struct OidcProvider {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
    token_endpoint_auth_methods_supported: Option<Vec<String>>,
}

struct OidcAttempt {
    started: Instant,
    epoch: String,
    nonce: String,
    verifier: String,
    redirect_uri: String,
    provider: OidcProvider,
}

fn oidc_attempts() -> &'static Mutex<HashMap<String, OidcAttempt>> {
    static ATTEMPTS: std::sync::OnceLock<Mutex<HashMap<String, OidcAttempt>>> = std::sync::OnceLock::new();
    ATTEMPTS.get_or_init(Mutex::default)
}

async fn oidc_json<T: serde::de::DeserializeOwned>(req: reqwest::RequestBuilder) -> Result<T> {
    let mut response = req.send().await?.error_for_status()?;
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > OIDC_LIMIT - buf.len() {
            refuse!("OIDC 响应超过大小限制");
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&buf)?)
}

fn oidc_endpoint(raw: &str) -> Result<reqwest::Url> {
    crate::egress::public_https_url(raw)
        .filter(|url| url.fragment().is_none())
        .context("invalid public HTTPS OIDC endpoint")
}

async fn oidc_provider(app: &App) -> Result<OidcProvider> {
    let issuer = app.db.auth_setting("oidc_issuer")?.unwrap_or_default();
    let issuer = issuer.trim();
    let configured = oidc_issuer_url(issuer).context("bad OIDC issuer")?;
    static DISCOVERY_CACHE: std::sync::OnceLock<Mutex<Option<(String, Instant, OidcProvider)>>> =
        std::sync::OnceLock::new();
    let cache = DISCOVERY_CACHE.get_or_init(Mutex::default);
    {
        let guard = crate::db::lock(cache);
        if let Some((cached_issuer, at, provider)) = guard.as_ref() {
            if cached_issuer == issuer && at.elapsed() < Duration::from_secs(60) {
                return Ok(provider.clone());
            }
        }
    }
    let discovery = oidc_endpoint(&format!("{}/.well-known/openid-configuration", configured.as_str().trim_end_matches('/')))?;
    let metadata: OidcProvider = oidc_json(crate::egress::public_client()?.get(discovery)).await?;
    if metadata.issuer != issuer {
        refuse!("OIDC 元数据中的发行者与配置不一致");
    }
    for endpoint in [&metadata.authorization_endpoint, &metadata.token_endpoint, &metadata.jwks_uri] {
        oidc_endpoint(endpoint)?;
    }
    *crate::db::lock(cache) = Some((issuer.to_owned(), Instant::now(), metadata.clone()));
    Ok(metadata)
}

pub async fn oidc_start(
    State(app): State<crate::Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
) -> Response {
    static OIDC_START_RATE: std::sync::OnceLock<Throttle> = std::sync::OnceLock::new();
    let ip = client_ip(&app, &headers, peer.ip());
    if !OIDC_START_RATE.get_or_init(Default::default).allow_burst(ip, 20, Duration::from_secs(60)) {
        return answer(StatusCode::TOO_MANY_REQUESTS, "正在进行的 OIDC 登录过多，请稍后再试");
    }
    if !oidc_enabled(&app) {
        return answer(StatusCode::PRECONDITION_FAILED, "OIDC 需要 HTTPS 发行者、客户端凭据及非空的管理员 sub 名单");
    }
    static OIDC_START_GATE: Semaphore = Semaphore::const_new(4);
    let Ok(_permit) = OIDC_START_GATE.try_acquire() else {
        return answer(StatusCode::TOO_MANY_REQUESTS, "正在进行的 OIDC 登录过多，请稍后再试");
    };
    let setup: Result<(String, OidcAttempt, reqwest::Url)> = async {
        let epoch = sso_epoch(&app, "oidc")?;
        let redirect_uri = oidc_redirect_uri(&app, &headers)?;
        let client_id = app.db.auth_setting("oidc_client_id")?.unwrap_or_default();
        let provider = oidc_provider(&app).await?;
        if sso_epoch(&app, "oidc")? != epoch {
            refuse!("OIDC 配置已变化，请重新登录");
        }
        let nonce = random_token();
        let verifier = random_token();
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let state = random_token();
        let mut url = oidc_endpoint(&provider.authorization_endpoint)?;
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", client_id.trim())
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("scope", "openid")
            .append_pair("state", &state)
            .append_pair("nonce", &nonce)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        Ok((state, OidcAttempt { started: Instant::now(), epoch, nonce, verifier, redirect_uri, provider }, url))
    }.await;
    let (state, attempt, url) = match setup {
        Ok(setup) => setup,
        Err(e) => return oidc_back_to_sign_in(&app, &headers, &e),
    };
    let mut attempts = crate::db::lock(oidc_attempts());
    attempts.retain(|_, attempt| attempt.started.elapsed() < CHALLENGE_TTL);
    if attempts.len() >= MAX_CHALLENGES {
        return answer(StatusCode::TOO_MANY_REQUESTS, "正在进行的 OIDC 登录过多，请稍后再试");
    }
    attempts.insert(state.clone(), attempt);
    with_cookies(Redirect::to(url.as_str()), [set_cookie(OIDC_STATE_COOKIE, &state, 300, app.secure_cookies(&headers))])
}

fn oidc_back_to_sign_in(app: &App, headers: &HeaderMap, e: &anyhow::Error) -> Response {
    let reason = e.downcast_ref::<Shown>()
        .map_or("OIDC 登录失败，请检查身份提供方配置后重试", |shown| shown.0.as_str());
    let fail_cookie = failure_cookie(reason, app.secure_cookies(headers));
    let clear = set_cookie(OIDC_STATE_COOKIE, "", 0, app.secure_cookies(headers));
    with_cookies(Redirect::to("/admin/nodes"), [clear, fail_cookie])
}

#[derive(Deserialize)]
struct OidcJwks {
    keys: Vec<OidcRsaKey>,
}

#[derive(Deserialize)]
struct OidcRsaKey {
    kty: String,
    kid: Option<String>,
    alg: Option<String>,
    #[serde(rename = "use")]
    usage: Option<String>,
    key_ops: Option<Vec<String>>,
    n: Option<String>,
    e: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum OidcAudience {
    Single(String),
    Many(Vec<String>),
}

fn verify_oidc_token(
    token: &str,
    keys: OidcJwks,
    expected_issuer: &str,
    client_id: &str,
    expected_nonce: &str,
) -> Result<String> {
    #[derive(Deserialize)]
    struct JoseHeader {
        alg: String,
        kid: Option<String>,
        crit: Option<Vec<String>>,
    }
    #[derive(Deserialize)]
    struct Claims {
        iss: String,
        sub: String,
        aud: OidcAudience,
        azp: Option<String>,
        exp: i64,
        iat: i64,
        nbf: Option<i64>,
        nonce: String,
    }
    let (signed, sig) = token.rsplit_once('.').context("malformed ID token")?;
    let (encoded_header, encoded_claims) = signed.split_once('.').context("malformed ID token")?;
    let header: JoseHeader = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(encoded_header)?)?;
    if header.alg != "RS256" || header.crit.is_some() {
        refuse!("OIDC ID Token 要求 RS256 签名");
    }
    let sig = URL_SAFE_NO_PAD.decode(sig)?;
    let valid = keys.keys.into_iter().any(|key| {
        if key.kty != "RSA"
            || header.kid.as_ref().is_some_and(|kid| key.kid.as_ref() != Some(kid))
            || key.alg.as_deref().is_some_and(|alg| alg != "RS256")
            || key.usage.as_deref().is_some_and(|usage| usage != "sig")
            || key.key_ops.is_some_and(|ops| !ops.iter().any(|op| op == "verify"))
        {
            return false;
        }
        let n = key.n.as_deref().and_then(|n| URL_SAFE_NO_PAD.decode(n).ok());
        let e = key.e.as_deref().and_then(|e| URL_SAFE_NO_PAD.decode(e).ok());
        match (n, e) {
            (Some(n), Some(e)) => ring::signature::RsaPublicKeyComponents { n, e }
                .verify(&ring::signature::RSA_PKCS1_2048_8192_SHA256, signed.as_bytes(), &sig)
                .is_ok(),
            _ => false,
        }
    });
    if !valid {
        refuse!("OIDC ID Token 签名校验失败");
    }
    let claims: Claims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(encoded_claims)?)?;
    let audience = match &claims.aud {
        OidcAudience::Single(aud) => std::slice::from_ref(aud),
        OidcAudience::Many(aud) => aud.as_slice(),
    };
    let now = Utc::now().timestamp();
    if claims.iss != expected_issuer || claims.sub.is_empty() || claims.sub.len() > 255
        || !audience.iter().any(|aud| aud == client_id)
        || (audience.len() > 1 || claims.azp.is_some()) && claims.azp.as_deref() != Some(client_id)
        || claims.exp <= now || claims.iat > now + 60
        || claims.nbf.is_some_and(|nbf| nbf > now + 60)
        || !constant_eq(claims.nonce.as_bytes(), expected_nonce.as_bytes())
    {
        refuse!("OIDC ID Token 的发行者、受众、有效期或随机数校验失败");
    }
    Ok(claims.sub)
}

pub async fn oidc_callback(
    State(app): State<crate::Shared>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<Callback>,
) -> Response {
    let outcome: Result<(String, String)> = async {
        let state = query.state.as_deref().unwrap_or_default();
        if state.is_empty() || cookie_value(&headers, OIDC_STATE_COOKIE).as_deref() != Some(state) {
            refuse!("登录已过期，请从登录页重新开始");
        }
        let attempt = crate::db::lock(oidc_attempts()).remove(state)
            .filter(|attempt| attempt.started.elapsed() < CHALLENGE_TTL)
            .context(Shown("登录已过期，请从登录页重新开始".into()))?;
        if query.error.is_some() {
            refuse!("身份提供方拒绝了登录");
        }
        if !oidc_enabled(&app)
            || sso_epoch(&app, "oidc")? != attempt.epoch
            || oidc_redirect_uri(&app, &headers)? != attempt.redirect_uri
        {
            refuse!("OIDC 配置已变化，请重新登录");
        }
        let Some(code) = query.code.as_deref().filter(|c| !c.is_empty()) else {
            refuse!("身份提供方未返回授权码");
        };
        let client_id = app.db.auth_setting("oidc_client_id")?.unwrap_or_default();
        let client_secret = app.db.auth_setting("oidc_client_secret")?.unwrap_or_default();
        if sso_epoch(&app, "oidc")? != attempt.epoch {
            refuse!("OIDC 配置已变化，请重新登录");
        }
        #[derive(Deserialize)]
        struct TokenResponse { id_token: String }
        let client = crate::egress::public_client()?;
        let mut form = format!(
            "grant_type=authorization_code&code={}&redirect_uri={}&code_verifier={}",
            urlencode(code), urlencode(&attempt.redirect_uri), urlencode(&attempt.verifier),
        );
        let mut request = client.post(oidc_endpoint(&attempt.provider.token_endpoint)?);
        let methods = attempt.provider.token_endpoint_auth_methods_supported.as_deref();
        let supports = |method: &str| methods.is_some_and(|methods| methods.iter().any(|m| m == method));
        if methods.is_none() || supports("client_secret_basic") {
            request = request.basic_auth(urlencode(client_id.trim()), Some(urlencode(&client_secret)));
        } else if supports("client_secret_post") {
            form.push_str(&format!("&client_id={}&client_secret={}", urlencode(client_id.trim()), urlencode(&client_secret)));
        } else {
            refuse!("OIDC 提供方不支持此面板的 Client Secret 认证方式");
        }
        let token: TokenResponse = oidc_json(
            request.header(header::CONTENT_TYPE, "application/x-www-form-urlencoded").body(form),
        ).await?;
        let jwks = oidc_json(client.get(oidc_endpoint(&attempt.provider.jwks_uri)?)).await?;
        let subject = verify_oidc_token(&token.id_token, jwks, &attempt.provider.issuer, client_id.trim(), &attempt.nonce)?;
        let allowed = app.db.auth_setting("oidc_admin_subjects")?.unwrap_or_default();
        if !allowed.split(',').map(str::trim).any(|sub| sub == subject) {
            refuse!("当前 SSO 账号不在允许登录的名单里");
        }
        let session = issue_sso_session(&app, &headers, "oidc", &subject, &attempt.epoch)?;
        Ok((session, subject))
    }.await;

    match outcome {
        Ok((session, subject)) => {
            let subject = crate::db::reported_text(&subject, 64);
            crate::notify::signed_in(&app, &format!("{} ({subject})", oidc_name(&app)), client_ip(&app, &headers, peer.ip()));
            let clear = set_cookie(OIDC_STATE_COOKIE, "", 0, app.secure_cookies(&headers));
            with_cookies(Redirect::to("/admin/nodes"), [clear, session])
        }
        Err(e) => {
            warn!("OIDC sign-in refused: {e:#}");
            oidc_back_to_sign_in(&app, &headers, &e)
        }
    }
}

fn default_viewer_role() -> String {
    "viewer".into()
}

#[derive(Deserialize)]
pub struct PanelUserBody {
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default = "default_viewer_role")]
    pub role: String,
    #[serde(default)]
    pub allowed_groups: String,
}

fn validate_panel_user_fields(
    username_raw: &str,
    role_raw: &str,
    groups_raw: &str,
) -> Result<(String, String, String), Response> {
    let username = username_raw.trim().to_ascii_lowercase();
    if username.len() < 2
        || username.len() > 32
        || username == "admin"
        || !username
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(answer(
            StatusCode::BAD_REQUEST,
            "子账号用户名需为 2-32 位字母/数字/下划线/短横线，且不能为 admin",
        ));
    }
    let role = role_raw.trim().to_ascii_lowercase();
    if !matches!(role.as_str(), "admin" | "operator" | "viewer") {
        return Err(answer(StatusCode::BAD_REQUEST, "角色必须为 admin、operator 或 viewer"));
    }
    if groups_raw.len() > 512 || groups_raw.chars().any(char::is_control) {
        return Err(answer(StatusCode::BAD_REQUEST, "授权分组列表长度不合法"));
    }
    let cleaned_groups = if groups_raw.trim() == "*" {
        "*".to_owned()
    } else {
        groups_raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(",")
    };
    Ok((username, role, cleaned_groups))
}

pub async fn list_users(_: Admin, State(app): State<Shared>) -> Response {
    match app.db.panel_users() {
        Ok(users) => Json(users).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn create_user(
    _: Admin,
    State(app): State<Shared>,
    body: BodyResult<PanelUserBody>,
) -> Response {
    let Json(b) = match body {
        Ok(v) => v,
        Err(e) => return answer(StatusCode::BAD_REQUEST, e.body_text()),
    };
    let (username, role, allowed_groups) =
        match validate_panel_user_fields(&b.username, &b.role, &b.allowed_groups) {
            Ok(v) => v,
            Err(r) => return r,
        };
    if b.password.chars().count() < 10 || b.password.len() > 256 {
        return answer(StatusCode::BAD_REQUEST, "子账号密码长度需在 10 到 256 位之间");
    }
    let pw = b.password;
    let pw_hash = match tokio::task::spawn_blocking(move || hash_password(&pw)).await {
        Ok(Ok(h)) => h,
        Ok(Err(e)) => return fail(e),
        Err(e) => return fail(e),
    };
    match app
        .db
        .create_panel_user(&username, &pw_hash, &role, &allowed_groups)
    {
        Ok(id) => Json(serde_json::json!({ "ok": true, "id": id })).into_response(),
        Err(e) => fail(e),
    }
}

pub async fn update_user(
    _: Admin,
    State(app): State<Shared>,
    Path(id): Path<i64>,
    body: BodyResult<PanelUserBody>,
) -> Response {
    let Json(b) = match body {
        Ok(v) => v,
        Err(e) => return answer(StatusCode::BAD_REQUEST, e.body_text()),
    };
    let (username, role, allowed_groups) =
        match validate_panel_user_fields(&b.username, &b.role, &b.allowed_groups) {
            Ok(v) => v,
            Err(r) => return r,
        };
    let password_hash = if !b.password.is_empty() {
        if b.password.chars().count() < 10 || b.password.len() > 256 {
            return answer(StatusCode::BAD_REQUEST, "子账号密码长度需在 10 到 256 位之间");
        }
        let pw = b.password;
        match tokio::task::spawn_blocking(move || hash_password(&pw)).await {
            Ok(Ok(h)) => Some(h),
            Ok(Err(e)) => return fail(e),
            Err(e) => return fail(e),
        }
    } else {
        None
    };
    match app.db.update_panel_user(
        id,
        &PanelUserInput {
            username,
            password_hash,
            role,
            allowed_groups,
        },
    ) {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => fail(e),
    }
}

pub async fn delete_user(_: Admin, State(app): State<Shared>, Path(id): Path<i64>) -> Response {
    match app.db.delete_panel_user(id) {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => fail(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_forwarded_entry_may_carry_a_port_or_brackets() {
        for (written, ip) in [
            ("1.2.3.4", Some("1.2.3.4")),
            ("1.2.3.4:5678", Some("1.2.3.4")),
            ("[2001:db8::1]:443", Some("2001:db8::1")),
            ("[2001:db8::1]", Some("2001:db8::1")),
            (" 2001:db8::1 ", Some("2001:db8::1")),
            ("unknown", None),
        ] {
            assert_eq!(entry(written), ip.map(|ip| ip.parse().unwrap()), "{written}");
        }
    }

    #[test]
    fn a_password_round_trips_fails_closed_and_never_repeats_a_salt() {
        let hash = hash_password("correct horse battery staple").unwrap();
        assert!(verify_password("correct horse battery staple", &hash));
        assert!(!verify_password("Correct horse battery staple", &hash));
        assert!(!verify_password("", &hash));
        // A corrupt or empty stored hash must fail closed.
        assert!(!verify_password("anything", "not-a-hash"));
        assert!(!verify_password("anything", ""));
        // The salt is per hash, so cracking one row does not reveal every other
        // row sharing that password.
        assert_ne!(hash_password("same").unwrap(), hash_password("same").unwrap());
    }

    /// One address through the full lockout lifecycle: attempts up to the limit
    /// are allowed, the next locks the address out, the window expires on its
    /// own, and a success clears it early. The window is shortened so expiry is
    /// reachable within the test.
    #[test]
    fn a_lockout_lands_expires_on_its_own_and_clears_on_success() {
        let window = Duration::from_millis(60);
        let t = Throttle { window, ..Default::default() };
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        let other: IpAddr = "203.0.113.8".parse().unwrap();
        let stale: IpAddr = "203.0.113.9".parse().unwrap();
        let held = || t.seen.lock().unwrap().len();

        t.record_failure(stale);
        for _ in 0..MAX_ATTEMPTS {
            assert!(!t.locked(ip), "attempts up to the limit are still allowed");
            t.record_failure(ip);
        }
        assert!(t.locked(ip), "the attempt past the limit is shut out");
        assert!(!t.locked(other), "the lockout must not spread to other addresses");

        // A lockout is a delay rather than a ban: the address is readmitted
        // automatically.
        std::thread::sleep(window * 2);
        assert!(!t.locked(ip), "an expired lockout must lift on its own");

        // `stale` is never queried, so only the sweep on entry can remove it.
        // Without it the map grows by one entry per address presented, for the
        // life of the process.
        assert_eq!(held(), 1, "the expired lockout is gone, stale is still held");
        t.record_failure(other);
        assert_eq!(held(), 1, "the stale address is swept, not carried");

        // A correct password clears the count, so two typos do not make the next
        // mistake a lockout.
        t.clear(other);
        assert_eq!(held(), 0);
    }

    #[test]
    fn github_admits_explicit_stable_ids_and_previously_bound_names() {
        let app = shared();
        app.db.set_github_allowed("Alice,bob,id:2121").unwrap();
        app.db.set(GITHUB_IDS, "alice:1001").unwrap();
        assert!(admit(&app, "renamed", "2121").is_ok());
        assert!(admit(&app, "bob", "3434").is_err(), "unbound names cannot issue admin sessions");
        let refused = |login: &str, account| {
            let e = admit(&app, login, account).expect_err(login);
            e.downcast_ref::<Shown>().expect("a reason for the sign-in page").0.to_lowercase()
        };

        assert!(admit(&app, "ALICE", "1001").is_ok(), "a listed name signs in whatever its case");
        assert!(admit(&app, "alice", "1001").is_ok(), "and its account returns");
        let reason = refused("alice", "2002");
        assert!(reason.contains("不是第一次登录时的那个账号") && !reason.contains("1001"), "{reason}");
        let reason = refused("mallory", "3003");
        assert!(reason.contains("mallory 不在允许登录的名单里"), "{reason}");
        assert!(!reason.contains("alice") && !reason.contains("bob"), "{reason}");
    }

    /// Taken by every test that passes through `PASSWORD_GATE`, which is
    /// process-wide: one holding every permit would refuse a parallel login.
    static GATE_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn shared() -> crate::Shared {
        std::sync::Arc::new(crate::App::for_test(crate::db::Db::open(":memory:").unwrap()))
    }

    fn peer() -> ConnectInfo<std::net::SocketAddr> {
        ConnectInfo("198.51.100.7:40000".parse().unwrap())
    }

    #[tokio::test]
    async fn a_password_signs_in_only_when_it_matches_and_signing_out_ends_the_session() {
        let _gate = GATE_TESTS.lock().await;
        let app = shared();
        app.db.replace_password(&hash_password("the-right-password").unwrap()).unwrap();
        let attempt = |password: &str| {
            let body = Json(LoginBody { username: None, password: password.into(), totp_code: None });
            login(State(app.clone()), peer(), HeaderMap::new(), body)
        };

        let wrong = attempt("a-wrong-password").await;
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
        assert!(wrong.headers().get(header::SET_COOKIE).is_none(), "a wrong password earns no session");

        let right = attempt("the-right-password").await;
        assert_eq!(right.status(), StatusCode::OK);
        let cookie = right.headers()[header::SET_COOKIE].to_str().unwrap().to_owned();
        assert!(cookie.contains(&format!("Max-Age={}", SESSION_DAYS * 86_400)), "{cookie}");
        let token = cookie.split(';').next().unwrap().split_once('=').unwrap().1;
        assert!(app.db.session_valid(&sha256(token)));
        let issued = issued_at(app.db.sessions().unwrap()[0].1);
        assert!((Utc::now().timestamp() - issued).abs() < 60, "valid for {SESSION_DAYS} days from now");

        let mut signed_in = HeaderMap::new();
        signed_in.insert(header::COOKIE, format!("{COOKIE}={token}").parse().unwrap());
        logout(State(app.clone()), signed_in).await;
        assert!(!app.db.session_valid(&sha256(token)), "signing out ends the session server-side");
    }

    /// The state check precedes any request to GitHub, so a callback the
    /// browser did not start is turned back with that reason and nothing else.
    #[tokio::test]
    async fn a_callback_the_browser_did_not_start_signs_nobody_in() {
        let app = shared();
        for (state, cookie) in
            [(Some("abc"), None), (Some("abc"), Some("xyz")), (None, Some("abc")), (Some(""), Some(""))]
        {
            let mut headers = HeaderMap::new();
            if let Some(cookie) = cookie {
                headers.insert(header::COOKIE, format!("{STATE_COOKIE}={cookie}").parse().unwrap());
            }
            let query =
                Callback { code: Some("code".into()), state: state.map(Into::into), ..Default::default() };
            let res = github_callback(State(app.clone()), peer(), headers, Query(query)).await;
            assert_eq!(res.headers()[header::LOCATION], "/admin/nodes", "{state:?} {cookie:?}");
            let set: Vec<_> =
                res.headers().get_all(header::SET_COOKIE).iter().map(|c| c.to_str().unwrap()).collect();
            assert!(!set.iter().any(|c| c.starts_with(&format!("{COOKIE}="))));
            let reason = format!("{FAILURE_COOKIE}={}", urlencode("登录已过期，请从登录页重新开始"));
            let failure = set
                .iter()
                .find(|c| c.starts_with(&format!("{reason};")))
                .expect("the reason rides in a cookie");
            // The sign-in page reads it from script, on the panel's path only.
            assert!(!failure.contains("HttpOnly") && failure.contains("; Path=/admin;"), "{failure}");
        }
    }

    /// A callback refused before GitHub names an account carries its own reason
    /// back, ends the sign-in it belonged to and joins the one recurring
    /// failure. The `error` cases are refused before the state is checked; the
    /// others pass that check. An unconfigured hub refuses before any request to
    /// GitHub, so a real code reaches `exchange` without touching the network.
    #[tokio::test]
    async fn a_callback_refused_before_github_names_an_account_carries_its_own_reason() {
        let app = shared();
        let cases = [
            (
                Callback { error: Some("access_denied".into()), ..Default::default() },
                "在 GitHub 上取消了授权",
            ),
            (
                Callback { error: Some("redirect_uri_mismatch".into()), ..Default::default() },
                "GitHub 拒绝了这次登录，原因见 hub 日志",
            ),
            (Callback { code: None, ..Default::default() }, "GitHub 没有返回授权码，请重新登录"),
            (
                Callback { code: Some(String::new()), ..Default::default() },
                "GitHub 没有返回授权码，请重新登录",
            ),
            (Callback { code: Some("code".into()), ..Default::default() }, "没有配置 GitHub 登录"),
        ];
        for (n, (query, reason)) in cases.into_iter().enumerate() {
            let query = Callback { state: Some("abc".into()), ..query };
            let mut headers = HeaderMap::new();
            headers.insert(header::COOKIE, format!("{STATE_COOKIE}=abc").parse().unwrap());
            let res = github_callback(State(app.clone()), peer(), headers, Query(query)).await;
            assert_eq!(res.headers()[header::LOCATION], "/admin/nodes", "{reason}");
            let set: Vec<_> =
                res.headers().get_all(header::SET_COOKIE).iter().map(|c| c.to_str().unwrap()).collect();
            assert!(!set.iter().any(|c| c.starts_with(&format!("{COOKIE}="))), "{reason}");
            let expected = format!("{FAILURE_COOKIE}={};", urlencode(reason));
            assert!(set.iter().any(|c| c.starts_with(&expected)), "{reason}: {set:?}");
            let cleared = format!("{STATE_COOKIE}=;");
            assert!(
                set.iter().any(|c| c.starts_with(&cleared) && c.contains("Max-Age=0")),
                "{reason}: {set:?}"
            );
            assert_eq!(app.github_callbacks.failures(), n as u64 + 1, "{reason}");
        }
    }

    /// The gate must refuse rather than queue: a queue admits the same flood,
    /// and each attempt that lands costs 19 MiB which remains in a thread's
    /// arena for the life of the process.
    #[tokio::test]
    async fn the_password_gate_refuses_a_flood_rather_than_queueing_it() {
        let _gate = GATE_TESTS.lock().await;
        let held: Vec<_> =
            (0..PASSWORD_CHECKS).map(|_| PASSWORD_GATE.try_acquire().expect("up to the limit")).collect();
        assert!(PASSWORD_GATE.try_acquire().is_err(), "the attempt past the limit must be refused");
        drop(held);
        assert!(PASSWORD_GATE.try_acquire().is_ok(), "permits come back when the checks finish");
    }

    /// Both ends of the same redirect: every form GitHub can send must parse,
    /// or it never reaches the handler and can be neither logged nor explained,
    /// and the reason sent back must survive encoding.
    #[test]
    fn every_callback_shape_parses_and_a_failure_reason_survives_the_round_trip() {
        let parse = |q: &str| serde_urlencoded::from_str::<Callback>(q);

        let ok = parse("code=abc&state=xyz").expect("the happy path");
        assert_eq!(ok.code.as_deref(), Some("abc"));
        assert_eq!(ok.state.as_deref(), Some("xyz"));

        // GitHub reports a refusal with no code.
        let denied = parse("error=access_denied&error_description=the+user+said+no&state=xyz")
            .expect("a refusal must parse, not 400");
        assert_eq!(denied.error.as_deref(), Some("access_denied"));
        assert_eq!(denied.error_description.as_deref(), Some("the user said no"));
        assert!(denied.code.is_none());

        // Truncated or empty callbacks must still reach the handler.
        assert!(parse("state=xyz").is_ok());
        assert!(parse("").is_ok());

        // Anything that would escape a cookie value or query string must be
        // encoded, or the reason arrives truncated at the first stray separator.
        assert_eq!(urlencode("a&b=c#d"), "a%26b%3Dc%23d");
        assert_eq!(urlencode("用户"), "%E7%94%A8%E6%88%B7");
        let reason = "no allowed GitHub users configured (a&b=c)";
        let back = parse(&format!("error={}", urlencode(reason))).expect("a reason must parse");
        assert_eq!(back.error.as_deref(), Some(reason), "the whole reason comes back");
    }

    /// A session cookie's round trip: the flags it is issued with, sharing a
    /// response with a second cookie, and being extracted from the single header
    /// the browser returns them in.
    #[test]
    fn a_session_cookie_goes_out_locked_down_alongside_others_and_parses_back() {
        let session = set_cookie(COOKIE, "abc123", 3_600, true);
        assert!(session.contains("HttpOnly") && session.contains("SameSite=Lax"));
        assert!(session.contains("Secure"));
        assert!(!set_cookie(COOKIE, "abc123", 3_600, false).contains("Secure"));

        // axum applies an array of header tuples with insert(), keeping only the
        // last Set-Cookie; this helper appends instead.
        let response = with_cookies(StatusCode::OK, [session, set_cookie(STATE_COOKIE, "s", 0, true)]);
        let set: Vec<_> = response.headers().get_all(header::SET_COOKIE).iter().collect();
        assert_eq!(set.len(), 2, "both cookies must reach the browser");
        // Empty entries are skipped rather than emitting a blank header.
        let response = with_cookies(StatusCode::OK, ["a=1".to_owned(), String::new()]);
        assert_eq!(response.headers().get_all(header::SET_COOKIE).iter().count(), 1);

        // And back: the browser returns them all in a single header.
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, "other=1; monitor_session=abc123; x=2".parse().unwrap());
        assert_eq!(cookie_value(&h, COOKIE).as_deref(), Some("abc123"));
        assert_eq!(cookie_value(&h, "missing"), None);
        assert_eq!(cookie_value(&HeaderMap::new(), COOKIE), None);
    }

    #[test]
    fn proxy_client_addresses_require_a_single_valid_ip_signature() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let mut app = crate::App::for_test(crate::db::Db::open(":memory:").unwrap());
        let secret = "proxy-attestation-key-with-at-least-32-bytes";
        app.proxy_ip_secret = Some(secret.into());
        app.db.set("origin_cdn_only", "on").unwrap();
        let xff = |v: &str| {
            let mut h = HeaderMap::new();
            h.insert("x-forwarded-for", v.parse().unwrap());
            h
        };
        let attested = |secret: &str, address: &str| {
            let address = ip(address);
            let mut headers = HeaderMap::new();
            headers.insert("x-lee-probe-client-ip", address.to_string().parse().unwrap());
            headers.insert(
                "x-lee-probe-client-ip-signature",
                proxy_client_ip_signature(secret, address).parse().unwrap(),
            );
            headers
        };

        let peer = ip("127.0.0.1");
        let forged = xff("10.0.0.2, 198.51.100.9");
        assert_eq!(client_ip(&app, &forged, peer), peer, "forwarding headers alone are ignored");
        assert_eq!(client_ip(&app, &attested("wrong-proxy-attestation-key-that-is-long-enough", "198.51.100.9"), peer), peer);
        assert_eq!(client_ip(&app, &attested(secret, "198.51.100.9"), peer), ip("198.51.100.9"));

        let mut attested_v2 = HeaderMap::new();
        attested_v2.insert("x-rustprobe-client-ip", "198.51.100.12".parse().unwrap());
        attested_v2.insert(
            "x-rustprobe-client-ip-signature",
            proxy_client_ip_signature_v2(secret, ip("198.51.100.12")).parse().unwrap(),
        );
        assert_eq!(client_ip(&app, &attested_v2, peer), ip("198.51.100.12"));

        // Mixed legacy + v2 headers must fail closed
        let mut mixed = attested_v2.clone();
        mixed.insert("x-lee-probe-client-ip", "198.51.100.9".parse().unwrap());
        assert_eq!(client_ip(&app, &mixed, peer), peer);

        let mut duplicate_signature = attested(secret, "198.51.100.9");
        let signature = proxy_client_ip_signature(secret, ip("198.51.100.9"));
        duplicate_signature.append("x-lee-probe-client-ip-signature", signature.parse().unwrap());
        assert_eq!(client_ip(&app, &duplicate_signature, peer), peer);
        let mut duplicate_address = attested(secret, "198.51.100.9");
        duplicate_address.append("x-lee-probe-client-ip", "198.51.100.10".parse().unwrap());
        assert_eq!(client_ip(&app, &duplicate_address, peer), peer);
        let mut mismatched_address = attested(secret, "198.51.100.9");
        mismatched_address.insert("x-lee-probe-client-ip", "198.51.100.10".parse().unwrap());
        assert_eq!(client_ip(&app, &mismatched_address, peer), peer);

        app.db.set("origin_cdn_only", "off").unwrap();
        assert_eq!(client_ip(&app, &attested(secret, "198.51.100.9"), peer), peer);

        // Node geolocation may use its reported forwarding headers. They never
        // participate in authentication or subscription rate-limit identities.
        let mut edge = xff("10.0.0.2, 203.0.113.7, 162.158.88.126");
        edge.insert("cf-connecting-ip", "::ffff:203.0.113.7".parse().unwrap());
        assert_eq!(node_ip(&app, &edge, ip("127.0.0.1")), ip("203.0.113.7"));
        assert_eq!(node_ip(&app, &forged, ip("127.0.0.1")), ip("198.51.100.9"));
        assert_eq!(node_ip(&app, &HeaderMap::new(), ip("203.0.113.5")), ip("203.0.113.5"));
        assert_eq!(node_ip(&app, &xff("10.0.0.2"), ip("203.0.113.5")), ip("203.0.113.5"));
    }

    /// Behind a CDN a node's address is the first public one of the list, where
    /// the throttle's key stays the edge. Whatever else is written ahead of it is
    /// the node's to choose.
    #[test]
    fn a_nodes_address_sees_through_a_cdn_edge_and_the_throttle_does_not() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let app = crate::App::for_test(crate::db::Db::open(":memory:").unwrap());
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "198.51.100.77, 162.158.88.126".parse().unwrap());
        for peer in ["127.0.0.1", "10.0.0.1", "162.158.88.126"] {
            assert_eq!(node_ip(&app, &h, ip(peer)), ip("198.51.100.77"), "{peer}");
        }
        assert_eq!(client_ip(&app, &h, ip("127.0.0.1")), ip("127.0.0.1"));
        assert_eq!(client_ip(&app, &h, ip("162.158.88.126")), ip("162.158.88.126"));
        // A list with nothing public in it falls back to the throttle's rule.
        let mut junk = HeaderMap::new();
        junk.insert("x-forwarded-for", "nonsense, 10.0.0.9".parse().unwrap());
        assert_eq!(node_ip(&app, &junk, ip("127.0.0.1")), ip("127.0.0.1"));
    }

    /// With the origin declared reachable by a CDN only, the visitor is what the
    /// CDN wrote, and what the caller put ahead of it never chooses the key.
    #[test]
    fn origin_cdn_only_uses_a_visitor_only_with_a_valid_proxy_signature() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let mut app = crate::App::for_test(crate::db::Db::open(":memory:").unwrap());
        let secret = "another-proxy-attestation-key-with-at-least-32-bytes";
        app.proxy_ip_secret = Some(secret.into());
        let xff = |v: &str| {
            let mut h = HeaderMap::new();
            h.insert("x-forwarded-for", v.parse().unwrap());
            h
        };
        // Forwarding headers without a valid signature are ignored.
        let tunnel = xff("192.0.2.1, 198.51.100.77, 127.0.0.1");
        assert_eq!(client_ip(&app, &tunnel, ip("127.0.0.1")), ip("127.0.0.1"));
        app.db.set("origin_cdn_only", "off").unwrap();
        assert_eq!(client_ip(&app, &tunnel, ip("127.0.0.1")), ip("127.0.0.1"));

        app.db.set("origin_cdn_only", "on").unwrap();
        let mut proxy = HeaderMap::new();
        proxy.insert("x-lee-probe-client-ip", "198.51.100.77".parse().unwrap());
        proxy.insert(
            "x-lee-probe-client-ip-signature",
            proxy_client_ip_signature(secret, ip("198.51.100.77")).parse().unwrap(),
        );
        proxy.insert("x-forwarded-for", "192.0.2.1, 162.158.88.126".parse().unwrap());
        assert_eq!(client_ip(&app, &proxy, ip("127.0.0.1")), ip("198.51.100.77"));
        assert_eq!(client_ip(&app, &proxy, ip("162.158.88.126")), ip("198.51.100.77"));
        assert_eq!(client_ip(&app, &tunnel, ip("162.158.88.126")), ip("162.158.88.126"));
    }

    #[test]
    fn an_ipv6_visitor_is_one_bucket_per_64() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let throttle = Throttle::default();
        for n in 0..MAX_ATTEMPTS {
            throttle.record_failure(ip(&format!("2001:db8:1:2::{n:x}")));
        }
        assert!(throttle.locked(ip("2001:db8:1:2:ffff::1")));
        assert!(!throttle.locked(ip("2001:db8:1:3::1")));
    }

    #[test]
    fn throttle_evicts_the_earliest_entry_when_at_capacity() {
        let throttle = Throttle::default();
        let first = IpAddr::V4(std::net::Ipv4Addr::from(1u32));
        throttle.record_failure(first);
        std::thread::sleep(Duration::from_millis(2));
        for n in 2..=(MAX_TRACKED_IPS as u32 + 1) {
            throttle.record_failure(IpAddr::V4(std::net::Ipv4Addr::from(n)));
        }
        let map = throttle.seen.lock().unwrap();
        assert_eq!(map.len(), MAX_TRACKED_IPS);
        assert!(!map.contains_key(&first), "the oldest entry is evicted first");
    }

    #[test]
    fn totp_matches_rfc6238_test_vectors_and_base32_round_trips() {
        // RFC 6238 Appendix B SHA-1 seed: ASCII "12345678901234567890"
        let seed = b"12345678901234567890";
        let b32 = base32_encode(seed);
        assert_eq!(b32, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
        assert_eq!(base32_decode(&b32).unwrap(), seed);

        // 8-digit vectors in RFC 6238 modulo 10^6:
        // t=59         -> 94287082 -> 287082
        // t=1111111109 -> 07081804 -> 081804
        // t=1234567890 -> 89005924 -> 005924
        // t=2000000000 -> 69279037 -> 279037
        for (ts, expected) in [
            (59i64, 287_082u32),
            (1_111_111_109, 81_804),
            (1_234_567_890, 5_924),
            (2_000_000_000, 279_037),
        ] {
            let got = totp_at(seed, ts as u64 / 30);
            assert_eq!(got, expected, "ts={ts}");
            assert!(verify_totp(seed, &format!("{expected:06}"), ts));
            // +/-1 step clock drift tolerance
            assert!(verify_totp(seed, &format!("{expected:06}"), ts + 29));
            assert!(!verify_totp(seed, &format!("{expected:06}"), ts + 90));
        }
    }

    #[tokio::test]
    async fn totp_login_returns_428_without_code_and_accepts_totp_or_single_use_recovery_code() {
        let _gate = GATE_TESTS.lock().await;
        let app = shared();
        app.db.replace_password(&hash_password("strong-pass-1234").unwrap()).unwrap();

        let seed = b"12345678901234567890";
        let secret_b32 = base32_encode(seed);
        let code_now = format!("{:06}", totp_at(seed, Utc::now().timestamp() as u64 / 30));

        let enable_res = totp_enable(
            Admin,
            State(app.clone()),
            Json(TotpEnableBody { secret: secret_b32, code: code_now.clone() }),
        )
        .await;
        assert_eq!(enable_res.status(), StatusCode::OK);
        let enable_bytes = axum::body::to_bytes(enable_res.into_body(), 16_384).await.unwrap();
        let enable_json: serde_json::Value = serde_json::from_slice(&enable_bytes).unwrap();
        let recovery_code = enable_json["recovery_codes"][0].as_str().unwrap().to_owned();
        assert!(totp_enabled(&app));

        // Correct password without totp_code -> 428 Precondition Required with JSON
        let step1 = login(
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(LoginBody { username: None, password: "strong-pass-1234".into(), totp_code: None }),
        )
        .await;
        assert_eq!(step1.status(), StatusCode::PRECONDITION_REQUIRED);
        let step1_bytes = axum::body::to_bytes(step1.into_body(), 4096).await.unwrap();
        let step1_json: serde_json::Value = serde_json::from_slice(&step1_bytes).unwrap();
        assert_eq!(step1_json["totp_required"], true);

        // Correct password + valid TOTP code -> 200 OK + session cookie
        let code_now = format!("{:06}", totp_at(seed, Utc::now().timestamp() as u64 / 30));
        let ok_totp = login(
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(LoginBody {
                username: None,
                password: "strong-pass-1234".into(),
                totp_code: Some(code_now.clone()),
            }),
        )
        .await;
        assert_eq!(ok_totp.status(), StatusCode::OK);

        // Replaying the exact same 6-digit TOTP code in the same 30s counter step is rejected!
        let replay_totp = login(
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(LoginBody {
                username: None,
                password: "strong-pass-1234".into(),
                totp_code: Some(code_now),
            }),
        )
        .await;
        assert_eq!(replay_totp.status(), StatusCode::UNAUTHORIZED);

        // Single-use recovery code works once and fails on reuse
        let ok_rec = login(
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(LoginBody {
                username: None,
                password: "strong-pass-1234".into(),
                totp_code: Some(recovery_code.clone()),
            }),
        )
        .await;
        assert_eq!(ok_rec.status(), StatusCode::OK);

        let reused = login(
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(LoginBody {
                username: None,
                password: "strong-pass-1234".into(),
                totp_code: Some(recovery_code),
            }),
        )
        .await;
        assert_eq!(reused.status(), StatusCode::UNAUTHORIZED);

        // Legacy 8-char recovery codes remain accepted once and rejected on replay
        let legacy_norm = "ABCD2345";
        app.db.set(TOTP_RECOVERY, &sha256(legacy_norm)).unwrap();
        assert!(consume_recovery_code(&app, "abcd-2345").unwrap());
        assert!(!consume_recovery_code(&app, "abcd-2345").unwrap());
    }

    #[tokio::test]
    async fn webauthn_passkey_es256_cbor_registration_login_and_clone_detection_work() {
        use ring::rand::SystemRandom;
        use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};

        let app = shared();
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
        let key_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        let pub_uncompressed = key_pair.public_key().as_ref(); // 0x04 || X[32] || Y[32]
        assert_eq!(pub_uncompressed.len(), 65);
        let x = &pub_uncompressed[1..33];
        let y = &pub_uncompressed[33..65];

        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "probe.example.com".parse().unwrap());

        // Strict origin binding: non-loopback Host without --site or site_url must be refused!
        let unpinned = passkey_register_start(Admin, State(app.clone()), headers.clone()).await;
        assert_eq!(unpinned.status(), StatusCode::BAD_REQUEST);
        app.db.set("site_url", "https://probe.example.com").unwrap();

        // 1. Start registration
        let start_res = passkey_register_start(Admin, State(app.clone()), headers.clone()).await;
        assert_eq!(start_res.status(), StatusCode::OK);
        let start_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(start_res.into_body(), 4096).await.unwrap()).unwrap();
        let reg_challenge = start_json["challenge"].as_str().unwrap();
        assert_eq!(start_json["rp_id"], "probe.example.com");

        // Build minimal canonical COSE_Key CBOR map for ES256:
        // {1: 2, 3: -7, -1: 1, -2: h'X', -3: h'Y'}
        let mut cose = vec![
            0xa5, // map(5)
            0x01, 0x02, // 1: 2 (EC2)
            0x03, 0x26, // 3: -7 (ES256)
            0x20, 0x01, // -1: 1 (P-256)
            0x21, 0x58, 0x20, // -2: bytes(32)
        ];
        cose.extend_from_slice(x);
        cose.extend_from_slice(&[0x22, 0x58, 0x20]); // -3: bytes(32)
        cose.extend_from_slice(y);

        let cred_raw = b"cred-es256-test-01";
        let cred_b64 = URL_SAFE_NO_PAD.encode(cred_raw);
        let rp_hash = Sha256::digest(b"probe.example.com");
        let mut reg_auth_data = Vec::new();
        reg_auth_data.extend_from_slice(&rp_hash);
        reg_auth_data.push(0x45); // UP (0x01) | UV (0x04) | AT (0x40)
        reg_auth_data.extend_from_slice(&1u32.to_be_bytes()); // signCount = 1
        reg_auth_data.extend_from_slice(&[0u8; 16]); // AAGUID
        reg_auth_data.extend_from_slice(&(cred_raw.len() as u16).to_be_bytes());
        reg_auth_data.extend_from_slice(cred_raw);
        reg_auth_data.extend_from_slice(&cose);

        // Wrap reg_auth_data in attestationObject CBOR map: {"authData": bytes}
        let mut att_obj = vec![0xa1, 0x68]; // map(1), text(8)
        att_obj.extend_from_slice(b"authData");
        att_obj.extend_from_slice(&[0x58, reg_auth_data.len() as u8]);
        att_obj.extend_from_slice(&reg_auth_data);

        let reg_client_data = serde_json::json!({
            "type": "webauthn.create",
            "challenge": reg_challenge,
            "origin": "https://probe.example.com",
        })
        .to_string();

        let fin_res = passkey_register_finish(
            Admin,
            State(app.clone()),
            Json(PasskeyRegisterFinishBody {
                name: "YubiKey 5C".into(),
                credential_id: cred_b64.clone(),
                client_data_json: URL_SAFE_NO_PAD.encode(reg_client_data.as_bytes()),
                attestation_object: Some(URL_SAFE_NO_PAD.encode(&att_obj)),
                public_key: None,
                public_key_alg: None,
                authenticator_data: None,
            }),
        )
        .await;
        assert_eq!(fin_res.status(), StatusCode::OK);
        assert!(app.db.has_passkeys());

        // 2. Start login & sign real ES256 assertion
        let login_start = passkey_login_start(State(app.clone()), peer(), headers.clone()).await;
        let login_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(login_start.into_body(), 4096).await.unwrap()).unwrap();
        let login_challenge = login_json["challenge"].as_str().unwrap();
        assert_eq!(login_json["allow_credentials"][0], cred_b64);

        let get_client_data = serde_json::json!({
            "type": "webauthn.get",
            "challenge": login_challenge,
            "origin": "https://probe.example.com",
        })
        .to_string();
        let mut assert_auth_data = Vec::new();
        assert_auth_data.extend_from_slice(&rp_hash);
        assert_auth_data.push(0x05); // UP | UV
        assert_auth_data.extend_from_slice(&2u32.to_be_bytes()); // signCount = 2 (> 1)

        let mut signed_payload = assert_auth_data.clone();
        signed_payload.extend_from_slice(&Sha256::digest(get_client_data.as_bytes()));
        let sig = key_pair.sign(&rng, &signed_payload).unwrap();

        let login_fin = passkey_login_finish(
            State(app.clone()),
            peer(),
            headers.clone(),
            Json(PasskeyLoginFinishBody {
                credential_id: cred_b64.clone(),
                authenticator_data: URL_SAFE_NO_PAD.encode(&assert_auth_data),
                client_data_json: URL_SAFE_NO_PAD.encode(get_client_data.as_bytes()),
                signature: URL_SAFE_NO_PAD.encode(sig.as_ref()),
            }),
        )
        .await;
        assert_eq!(login_fin.status(), StatusCode::OK);
        assert!(login_fin.headers().get(header::SET_COOKIE).is_some());

        // 3. Replay / rolled-back signCount (= 2 again) must be rejected
        let login_start2 = passkey_login_start(State(app.clone()), peer(), headers.clone()).await;
        let ch2 = serde_json::from_slice::<serde_json::Value>(
            &axum::body::to_bytes(login_start2.into_body(), 4096).await.unwrap(),
        )
        .unwrap()["challenge"]
            .as_str()
            .unwrap()
            .to_owned();
        let cd2 = serde_json::json!({
            "type": "webauthn.get",
            "challenge": ch2,
            "origin": "https://probe.example.com",
        })
        .to_string();
        let mut payload2 = assert_auth_data.clone(); // still signCount = 2!
        payload2.extend_from_slice(&Sha256::digest(cd2.as_bytes()));
        let sig2 = key_pair.sign(&rng, &payload2).unwrap();
        let cloned_res = passkey_login_finish(
            State(app.clone()),
            peer(),
            headers,
            Json(PasskeyLoginFinishBody {
                credential_id: cred_b64,
                authenticator_data: URL_SAFE_NO_PAD.encode(&assert_auth_data),
                client_data_json: URL_SAFE_NO_PAD.encode(cd2.as_bytes()),
                signature: URL_SAFE_NO_PAD.encode(sig2.as_ref()),
            }),
        )
        .await;
        assert_eq!(cloned_res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn rbac_sub_account_crud_and_login_issue_scoped_sessions() {
        let _gate = GATE_TESTS.lock().await;
        let app = shared();
        let created = create_user(
            Admin,
            State(app.clone()),
            Ok(Json(PanelUserBody {
                username: "Ops_Alice".into(),
                password: "operator-password-123".into(),
                role: "operator".into(),
                allowed_groups: "APAC, Homelab".into(),
            })),
        )
        .await;
        assert_eq!(created.status(), StatusCode::OK);

        let bad_res = login(
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(LoginBody {
                username: Some("ops_alice".into()),
                password: "wrong-password".into(),
                totp_code: None,
            }),
        )
        .await;
        assert_eq!(bad_res.status(), StatusCode::UNAUTHORIZED);

        let ok_res = login(
            State(app.clone()),
            peer(),
            HeaderMap::new(),
            Json(LoginBody {
                username: Some("ops_alice".into()),
                password: "operator-password-123".into(),
                totp_code: None,
            }),
        )
        .await;
        assert_eq!(ok_res.status(), StatusCode::OK);
        let cookie = ok_res.headers()[header::SET_COOKIE].to_str().unwrap().to_owned();
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, cookie.split(';').next().unwrap().parse().unwrap());
        let meta = session_user(&app, &h).unwrap();
        assert_eq!(meta.role, "operator");
        assert_eq!(meta.username, "ops_alice");
        assert_eq!(meta.allowed_groups, "APAC,Homelab");
        assert!(!authed(&app, &h), "operator session must not pass admin authed()");
    }
    #[test]
    fn passkeys_require_the_configured_browser_origin_and_user_verification() {
        let app = shared();
        app.db.set("site_url", "https://probe.example.com:8443").unwrap();
        let origin = || resolve_passkey_origin(&app, &HeaderMap::new()).unwrap();
        assert_eq!(origin().rp_id, "probe.example.com");
        assert_eq!(origin().origin, "https://probe.example.com:8443");

        let allowed = origin().origin;
        for (site, cross_origin, accepted) in [
            (allowed.as_str(), false, true),
            ("https://probe.example.com", false, false),
            (allowed.as_str(), true, false),
        ] {
            let challenge = app.challenges.issue(ChallengeKind::Login, origin());
            let data = serde_json::to_vec(&serde_json::json!({
                "type": "webauthn.get", "challenge": challenge, "origin": site, "crossOrigin": cross_origin,
            })).unwrap();
            assert_eq!(verify_client_data(&data, &app.challenges, ChallengeKind::Login).is_ok(), accepted);
        }

        let mut data = Sha256::digest(origin().rp_id.as_bytes()).to_vec();
        data.extend_from_slice(&[0x01, 0, 0, 0, 0]);
        assert!(verify_auth_data_header(&data, &origin().rp_id).is_err());
        data[32] = 0x05;
        assert!(verify_auth_data_header(&data, &origin().rp_id).is_ok());
    }

    #[test]
    fn login_challenges_do_not_consume_registration_capacity() {
        let pool = Challenges::default();
        let site = || PasskeyOrigin { rp_id: "localhost".into(), origin: "http://localhost".into() };
        let registration = pool.issue(ChallengeKind::Register, site());
        for _ in 0..=MAX_CHALLENGES {
            pool.issue(ChallengeKind::Login, site());
        }
        assert_eq!(crate::db::lock(&pool.login).len(), MAX_CHALLENGES);
        assert!(pool.take(&registration, ChallengeKind::Register).is_some());
        assert!(pool.take(&registration, ChallengeKind::Register).is_none());
    }
}
