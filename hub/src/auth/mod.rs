//! Authentication subsystem: sessions, Argon2 login & throttling, GitHub/OIDC SSO,
//! TOTP 2FA, WebAuthn Passkeys, and RBAC sub-account management.

mod oauth;
mod passkey;
mod session;
mod totp;
mod users;

pub use crate::api::Admin;
pub use oauth::{
    allowed_logins, bound_id, github_callback, github_enabled, github_id, github_start,
    keep_listed, oidc_callback, oidc_enabled, oidc_issuer_url, oidc_name, oidc_start, GITHUB_IDS,
};
pub use passkey::{
    delete_passkey, list_passkeys, passkey_login_finish, passkey_login_start,
    passkey_register_finish, passkey_register_start, Challenges,
};
pub use session::{
    authed, client_ip, constant_eq, current_session, hash_password, issue_password_session,
    issued_at, login, logout, node_ip, proxy_ip_secret_from_env, random_token, session_user,
    sha256, with_cookies, Throttle,
};
pub use totp::{totp_disable, totp_enable, totp_enabled, totp_setup};
pub use users::{create_user, delete_user, list_users, update_user};

#[cfg(test)]
pub use session::COOKIE;
#[cfg(test)]
pub use totp::{TOTP_LAST_STEP, TOTP_RECOVERY, TOTP_SECRET};
