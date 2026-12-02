//! Scheduled AEAD-encrypted off-site database backup engine (v5.0 D16).
//!
//! Pipeline: `VACUUM INTO` consistent snapshot -> `flate2` gzip -> `LPBK1`
//! `ChaCha20-Poly1305` envelope encryption (`HKDF-SHA256`) -> pure-Rust upload
//! over AWS SigV4 (`PUT` to S3 / Cloudflare R2 / MinIO), WebDAV (`PUT`), or
//! Telegram Bot API (`sendDocument` multipart/form-data).

use std::io::Write;
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{Datelike, Utc};
use flate2::write::GzEncoder;
use flate2::Compression;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305};
use ring::hkdf::{KeyType, Salt, HKDF_SHA256};
use ring::hmac;
use sha2::{Digest, Sha256};

use crate::api::{answer, Shared};
use crate::auth::Admin;
use crate::ddns::rfc3986_encode;

pub const BACKUP_MAGIC: &[u8; 5] = b"LPBK1";
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);

struct HkdfLen32;

impl KeyType for HkdfLen32 {
    fn len(&self) -> usize {
        32
    }
}

struct ScratchGuard(String);

impl Drop for ScratchGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(format!("{}-wal", self.0));
        let _ = std::fs::remove_file(format!("{}-shm", self.0));
    }
}

fn derive_backup_key(secret_material: &[u8], salt: &[u8; 16]) -> Result<LessSafeKey> {
    let prk = Salt::new(HKDF_SHA256, salt).extract(secret_material);
    let info = [b"leeprobe-backup-v1".as_slice()];
    let mut key_bytes = [0u8; 32];
    prk.expand(&info, HkdfLen32)
        .map_err(|_| anyhow!("HKDF expand failed"))?
        .fill(&mut key_bytes)
        .map_err(|_| anyhow!("HKDF fill failed"))?;
    let unbound = UnboundKey::new(&CHACHA20_POLY1305, &key_bytes)
        .map_err(|_| anyhow!("ChaCha20-Poly1305 key init failed"))?;
    Ok(LessSafeKey::new(unbound))
}

/// Compresses `raw_db` with gzip and seals it into an `LPBK1` AEAD blob:
/// `b"LPBK1" (5) || salt (16) || nonce (12) || ciphertext || poly1305_tag (16)`.
pub fn encrypt_backup_blob(raw_db: &[u8], secret_material: &[u8]) -> Result<Vec<u8>> {
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(raw_db)?;
    let compressed = gz.finish()?;

    let salt = rand::random::<[u8; 16]>();
    let nonce_bytes = rand::random::<[u8; 12]>();
    let key = derive_backup_key(secret_material, &salt)?;

    let mut payload = compressed;
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce_bytes),
        Aad::from(BACKUP_MAGIC),
        &mut payload,
    )
    .map_err(|_| anyhow!("ChaCha20-Poly1305 backup encryption failed"))?;

    let mut out = Vec::with_capacity(5 + 16 + 12 + payload.len());
    out.extend_from_slice(BACKUP_MAGIC);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&payload);
    Ok(out)
}

#[cfg(test)]
pub fn decrypt_backup_blob(blob: &[u8], secret_material: &[u8]) -> Result<Vec<u8>> {
    use std::io::Read as _;
    if blob.len() < 5 + 16 + 12 + 16 || &blob[..5] != BACKUP_MAGIC {
        bail!("invalid LPBK1 backup header");
    }
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&blob[5..21]);
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes.copy_from_slice(&blob[21..33]);
    let key = derive_backup_key(secret_material, &salt)?;
    let mut ct = blob[33..].to_vec();
    let plain_gz = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(BACKUP_MAGIC),
            &mut ct,
        )
        .map_err(|_| anyhow!("LPBK1 authentication failed"))?;
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(&*plain_gz).read_to_end(&mut out)?;
    Ok(out)
}

// ---- Pure-Rust AWS Signature Version 4 (`s3` `PUT`) ----

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let k = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&k, data);
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

pub struct AwsSigV4Headers {
    pub authorization: String,
    pub amz_date: String,
    pub content_sha256: String,
}

pub fn sign_aws_v4_put(
    url: &reqwest::Url,
    region: &str,
    access_key: &str,
    secret_key: &str,
    payload: &[u8],
    amz_date: &str,
    date_stamp: &str,
) -> Result<AwsSigV4Headers> {
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("S3 endpoint URL missing host"))?;
    let host_hdr = match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_owned(),
    };
    let canonical_uri = {
        let path = url.path();
        if path.is_empty() {
            "/".to_owned()
        } else {
            path.split('/')
                .map(rfc3986_encode)
                .collect::<Vec<_>>()
                .join("/")
        }
    };
    let content_sha256 = hex::encode(Sha256::digest(payload));
    let canonical_headers =
        format!("host:{host_hdr}\nx-amz-content-sha256:{content_sha256}\nx-amz-date:{amz_date}\n");
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_request = format!(
        "PUT\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{content_sha256}"
    );
    let credential_scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        hex::encode(Sha256::digest(canonical_request.as_bytes()))
    );

    let k_secret = format!("AWS4{secret_key}");
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    Ok(AwsSigV4Headers {
        authorization,
        amz_date: amz_date.to_owned(),
        content_sha256,
    })
}

async fn upload_s3(app: &Shared, filename: &str, blob: Vec<u8>) -> Result<()> {
    let endpoint = app.db.get("backup_s3_endpoint").unwrap_or_default();
    let endpoint = endpoint.trim().trim_end_matches('/');
    let bucket = app.db.get("backup_s3_bucket").unwrap_or_default();
    let bucket = bucket.trim().trim_matches('/');
    let access_key = app.db.get("backup_s3_access_key").unwrap_or_default();
    let secret_key = app.db.get("backup_s3_secret_key").unwrap_or_default();
    let region = app
        .db
        .get("backup_s3_region")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "auto".into());
    let prefix = app.db.get("backup_s3_prefix").unwrap_or_default();
    let prefix = prefix.trim().trim_matches('/');

    if endpoint.is_empty() || bucket.is_empty() || access_key.trim().is_empty() || secret_key.trim().is_empty() {
        bail!("请先完整填写 S3 / R2 Endpoint、Bucket、AccessKey 与 SecretKey");
    }
    let key_path = if prefix.is_empty() {
        filename.to_owned()
    } else {
        format!("{prefix}/{filename}")
    };
    let full_url = format!("{endpoint}/{bucket}/{key_path}");
    if !crate::notify::valid_public_https_url(&full_url) {
        bail!("S3 Endpoint 必须为合法的公网 HTTPS 地址");
    }
    let parsed = reqwest::Url::parse(&full_url)?;
    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let sig = sign_aws_v4_put(
        &parsed,
        region.trim(),
        access_key.trim(),
        secret_key.trim(),
        &blob,
        &amz_date,
        &date_stamp,
    )?;

    let resp = tokio::time::timeout(
        UPLOAD_TIMEOUT,
        app.http
            .put(parsed)
            .header(header::AUTHORIZATION, sig.authorization)
            .header("x-amz-date", sig.amz_date)
            .header("x-amz-content-sha256", sig.content_sha256)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(blob)
            .send(),
    )
    .await
    .map_err(|_| anyhow!("S3 上传超时"))??;

    if !resp.status().is_success() {
        bail!("S3 服务返回 HTTP {}", resp.status().as_u16());
    }
    Ok(())
}

async fn upload_webdav(app: &Shared, filename: &str, blob: Vec<u8>) -> Result<()> {
    let base = app.db.get("backup_webdav_url").unwrap_or_default();
    let base = base.trim().trim_end_matches('/');
    let user = app.db.get("backup_webdav_user").unwrap_or_default();
    let pass = app.db.get("backup_webdav_password").unwrap_or_default();

    if base.is_empty() {
        bail!("请先填写 WebDAV 目录 URL");
    }
    let put_url = format!("{base}/{filename}");
    if !crate::notify::valid_public_https_url(&put_url) {
        bail!("WebDAV 地址必须为合法的公网 HTTPS 地址");
    }

    let mut req = app
        .http
        .put(&put_url)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(blob);
    if !user.trim().is_empty() {
        req = req.basic_auth(user.trim(), Some(pass.as_str()));
    }
    let resp = tokio::time::timeout(UPLOAD_TIMEOUT, req.send())
        .await
        .map_err(|_| anyhow!("WebDAV 上传超时"))??;

    if !resp.status().is_success() {
        bail!("WebDAV 服务返回 HTTP {}", resp.status().as_u16());
    }
    Ok(())
}

fn build_telegram_multipart(
    boundary: &str,
    chat_id: &str,
    caption: &str,
    filename: &str,
    file_bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(file_bytes.len() + 512);
    let _ = write!(
        body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"chat_id\"\r\n\r\n{chat_id}\r\n"
    );
    let _ = write!(
        body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"caption\"\r\n\r\n{caption}\r\n"
    );
    let _ = write!(
        body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"document\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
    );
    body.extend_from_slice(file_bytes);
    let _ = write!(body, "\r\n--{boundary}--\r\n");
    body
}

async fn upload_telegram(app: &Shared, filename: &str, blob: Vec<u8>) -> Result<()> {
    let token = app
        .db
        .get("backup_telegram_token")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| app.db.get("notify_telegram_token"))
        .unwrap_or_default();
    let chat_id = app
        .db
        .get("backup_telegram_chat_id")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| app.db.get("notify_telegram_chat"))
        .unwrap_or_default();

    if token.trim().is_empty() || chat_id.trim().is_empty() {
        bail!("请先填写 Telegram Bot Token 与 Chat ID");
    }
    let token_clean = token.trim();
    if !token_clean
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_'))
    {
        bail!("Telegram Bot Token 格式无效");
    }

    let boundary = format!("----LeeProbeBackup{}", hex::encode(rand::random::<[u8; 12]>()));
    let site_title = app
        .db
        .get("site_name")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Monitor".into());
    let caption = format!("🔒 {site_title} 加密异地灾备 ({:.1} KiB)", blob.len() as f64 / 1024.0);
    let multipart = build_telegram_multipart(&boundary, chat_id.trim(), &caption, filename, &blob);
    let url = format!("https://api.telegram.org/bot{token_clean}/sendDocument");

    let resp = tokio::time::timeout(
        UPLOAD_TIMEOUT,
        app.http
            .post(&url)
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(multipart)
            .send(),
    )
    .await
    .map_err(|_| anyhow!("Telegram 上传超时"))??;

    if !resp.status().is_success() {
        bail!("Telegram API 返回 HTTP {}", resp.status().as_u16());
    }
    Ok(())
}

pub async fn run_remote_backup(app: &Shared) -> Result<(usize, String)> {
    let target = app
        .db
        .get("backup_target")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "s3".into());
    if !matches!(target.as_str(), "s3" | "webdav" | "telegram") {
        bail!("不支持的异地备份目标: {target}");
    }

    let db_file = app.db.file();
    if db_file.is_empty() {
        bail!("内存模式数据库不支持导出异地备份");
    }

    let hub = app.clone();
    let encrypted = tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
        let nonce = hex::encode(rand::random::<[u8; 8]>());
        let scratch_path = format!("{db_file}.remote-bak-{nonce}");
        let _guard = ScratchGuard(scratch_path.clone());
        hub.db.backup_into(&scratch_path)?;
        let raw_bytes = std::fs::read(&scratch_path)?;
        let passphrase = hub.db.get("backup_passphrase").unwrap_or_default();
        let secret = if !passphrase.trim().is_empty() {
            passphrase.trim().as_bytes().to_vec()
        } else {
            hub.db.keyring().raw_bytes().to_vec()
        };
        encrypt_backup_blob(&raw_bytes, &secret)
    })
    .await??;

    let bytes_len = encrypted.len();
    let filename = format!("leeprobe-{}.db.gz.lpbk", Utc::now().format("%Y%m%d-%H%M%SZ"));

    let upload_res = match target.as_str() {
        "s3" => upload_s3(app, &filename, encrypted).await,
        "webdav" => upload_webdav(app, &filename, encrypted).await,
        "telegram" => upload_telegram(app, &filename, encrypted).await,
        _ => bail!("不支持的备份目标"),
    };

    let now_str = Utc::now().timestamp().to_string();
    let _ = app.db.set("backup_last_at", &now_str);
    match upload_res {
        Ok(()) => {
            let _ = app
                .db
                .set("backup_last_status", &format!("ok:{target}:{bytes_len}"));
            Ok((bytes_len, target))
        }
        Err(e) => {
            let _ = app.db.set("backup_last_status", &format!("error: {e}"));
            Err(e)
        }
    }
}

pub async fn trigger_backup_remote(_: Admin, State(app): State<Shared>) -> Response {
    match run_remote_backup(&app).await {
        Ok((bytes, target)) => Json(serde_json::json!({
            "ok": true,
            "bytes": bytes,
            "target": target,
        }))
        .into_response(),
        Err(e) => answer(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

pub async fn maybe_run_scheduled_backup(app: &Shared) {
    let schedule = app.db.get("backup_schedule").unwrap_or_default();
    if !matches!(schedule.as_str(), "daily" | "weekly") {
        return;
    }
    let want_hour = app
        .db
        .get("backup_hour")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(3)
        .min(23);

    let now = Utc::now();
    let zone = app.db.hub_zone();
    let local_date = zone.date(now);
    let local_hour = {
        let midnight = zone.instant(
            local_date.and_hms_opt(0, 0, 0).unwrap_or(chrono::NaiveDateTime::MIN),
        );
        let secs = (now.timestamp() - midnight.timestamp()).rem_euclid(86_400);
        (secs / 3_600) as u32
    };
    if local_hour != want_hour {
        return;
    }
    if schedule == "weekly" && local_date.weekday().num_days_from_monday() != 0 {
        return;
    }
    let slot_key = format!("{local_date}-{want_hour}");
    if app.db.get("backup_last_slot").as_deref() == Some(slot_key.as_str()) {
        return;
    }
    let _ = app.db.set("backup_last_slot", &slot_key);
    let _ = run_remote_backup(app).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lpbk1_chacha20_poly1305_envelope_and_aws_sigv4_put_work() {
        let raw = b"SQLite format 3\0synthetic-snapshot-pages-for-v5-test";
        let pass = b"correct-horse-battery-staple";
        let sealed = encrypt_backup_blob(raw, pass).unwrap();
        assert_eq!(&sealed[..5], b"LPBK1");
        assert!(!sealed.windows(15).any(|w| w == b"SQLite format 3"));

        let opened = decrypt_backup_blob(&sealed, pass).unwrap();
        assert_eq!(opened, raw);
        assert!(decrypt_backup_blob(&sealed, b"wrong-passphrase").is_err());

        let url = reqwest::Url::parse("https://s3.us-east-1.amazonaws.com/my-bucket/backups/test.lpbk")
            .unwrap();
        let sig = sign_aws_v4_put(
            &url,
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            b"hello-backup",
            "20261202T030000Z",
            "20261202",
        )
        .unwrap();
        assert!(sig
            .authorization
            .starts_with("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261202/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature="));
        assert_eq!(sig.authorization.split("Signature=").nth(1).unwrap().len(), 64);
    }
}
