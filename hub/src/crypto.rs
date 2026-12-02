//! Envelope AEAD encryption (`ChaCha20-Poly1305`) for secrets stored at rest in
//! SQLite (`node.token`, `notify_channel.{target,secret}`, and credential
//! settings).
//!
//! Master key resolution order:
//! 1. `MONITOR_SECRET_KEY` environment variable (SHA-256 hashed to 32 bytes);
//! 2. `<db_path>.key` beside the SQLite file (64-char hex of 32 random bytes,
//!    created automatically with `0600` permissions on Unix);
//! 3. Ephemeral 32 random bytes for `:memory:` databases.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};

use anyhow::{anyhow, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305};
use sha2::{Digest, Sha256};
use tracing::warn;

pub const ENC_PREFIX: &str = "enc:v1:";

pub struct Keyring {
    key: LessSafeKey,
    raw: [u8; 32],
}

impl Keyring {
    pub fn from_bytes(raw: [u8; 32]) -> Result<Self> {
        let unbound =
            UnboundKey::new(&CHACHA20_POLY1305, &raw).map_err(|_| anyhow!("invalid ChaCha20-Poly1305 key"))?;
        Ok(Self { key: LessSafeKey::new(unbound), raw })
    }

    pub fn raw_bytes(&self) -> &[u8; 32] {
        &self.raw
    }

    pub fn load_or_create(db_path: &str) -> Result<Self> {
        if let Ok(env_secret) = std::env::var("MONITOR_SECRET_KEY") {
            let trimmed = env_secret.trim();
            if !trimmed.is_empty() {
                let raw: [u8; 32] = Sha256::digest(trimmed.as_bytes()).into();
                return Self::from_bytes(raw);
            }
        }
        if db_path.is_empty() || db_path == ":memory:" || db_path.starts_with("file::memory:") {
            return Self::from_bytes(rand::random::<[u8; 32]>());
        }
        let key_path = format!("{db_path}.key");
        let raw = load_or_write_key_file(&key_path)?;
        Self::from_bytes(raw)
    }

    /// Encrypts `plaintext` as `"enc:v1:<nonce_b64url>:<ct_tag_b64url>"`.
    /// Empty strings remain empty so "unset" predicates stay unchanged.
    pub fn seal(&self, plaintext: &str) -> Result<String> {
        if plaintext.is_empty() {
            return Ok(String::new());
        }
        let nonce_bytes = rand::random::<[u8; 12]>();
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);
        let mut buf = plaintext.as_bytes().to_vec();
        self.key
            .seal_in_place_append_tag(nonce, Aad::empty(), &mut buf)
            .map_err(|_| anyhow!("ChaCha20-Poly1305 seal failed"))?;
        Ok(format!(
            "{ENC_PREFIX}{}:{}",
            URL_SAFE_NO_PAD.encode(nonce_bytes),
            URL_SAFE_NO_PAD.encode(&buf)
        ))
    }

    /// Decrypts a `"enc:v1:..."` value, returning `""` if authentication fails
    /// (e.g. key rotated or mismatched backup) so startup never panics. Values
    /// without the prefix are returned unchanged for seamless migration.
    pub fn open(&self, stored: &str) -> String {
        if stored.is_empty() {
            return String::new();
        }
        let Some(rest) = stored.strip_prefix(ENC_PREFIX) else {
            return stored.to_owned();
        };
        let Some((nonce_b64, ct_b64)) = rest.split_once(':') else {
            warn!("malformed enc:v1 ciphertext (missing separator)");
            return String::new();
        };
        let Ok(nonce_vec) = URL_SAFE_NO_PAD.decode(nonce_b64.as_bytes()) else {
            warn!("malformed enc:v1 nonce encoding");
            return String::new();
        };
        let Ok(nonce_arr): Result<[u8; 12], _> = nonce_vec.try_into() else {
            warn!("invalid enc:v1 nonce length");
            return String::new();
        };
        let Ok(mut buf) = URL_SAFE_NO_PAD.decode(ct_b64.as_bytes()) else {
            warn!("malformed enc:v1 payload encoding");
            return String::new();
        };
        match self.key.open_in_place(Nonce::assume_unique_for_key(nonce_arr), Aad::empty(), &mut buf) {
            Ok(plain) => String::from_utf8(plain.to_vec()).unwrap_or_default(),
            Err(_) => {
                warn!("decrypting secret at rest failed; check MONITOR_SECRET_KEY or the .key file");
                String::new()
            }
        }
    }
}

fn decode_key_text(text: &str) -> [u8; 32] {
    let trimmed = text.trim();
    if let Ok(decoded) = hex::decode(trimmed) {
        if let Ok(arr) = <[u8; 32]>::try_from(decoded.as_slice()) {
            return arr;
        }
    }
    Sha256::digest(trimmed.as_bytes()).into()
}

fn restrict_key_file(path: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn load_or_write_key_file(path: &str) -> Result<[u8; 32]> {
    match fs::read_to_string(path) {
        Ok(existing) if !existing.trim().is_empty() => {
            restrict_key_file(path);
            return Ok(decode_key_text(&existing));
        }
        Ok(_) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }

    let generated = rand::random::<[u8; 32]>();
    let hex_text = hex::encode(generated);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);

    match opts.open(path) {
        Ok(mut file) => {
            file.write_all(hex_text.as_bytes())?;
            file.sync_all()?;
            restrict_key_file(path);
            Ok(generated)
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            let content = fs::read_to_string(path)?;
            if content.trim().is_empty() {
                fs::write(path, hex_text.as_bytes())?;
                restrict_key_file(path);
                Ok(generated)
            } else {
                restrict_key_file(path);
                Ok(decode_key_text(&content))
            }
        }
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_and_open_round_trip_passthrough_and_fail_gracefully_on_wrong_key() {
        let k1 = Keyring::from_bytes([0x11; 32]).unwrap();
        let k2 = Keyring::from_bytes([0x22; 32]).unwrap();

        assert_eq!(k1.seal("").unwrap(), "");
        assert_eq!(k1.open(""), "");
        assert_eq!(k1.open("legacy-plaintext-token"), "legacy-plaintext-token");

        let sealed_a = k1.seal("secret-node-token-123").unwrap();
        let sealed_b = k1.seal("secret-node-token-123").unwrap();
        assert!(sealed_a.starts_with(ENC_PREFIX));
        assert_ne!(sealed_a, sealed_b, "random 96-bit nonce per encryption");
        assert_eq!(k1.open(&sealed_a), "secret-node-token-123");
        assert_eq!(k1.open(&sealed_b), "secret-node-token-123");
        assert_eq!(k2.open(&sealed_a), "", "wrong key yields empty string instead of panicking");
        assert_eq!(k1.open("enc:v1:broken"), "");
    }

    #[test]
    fn key_file_is_persisted_beside_database_and_reused_across_reopens() {
        let dir = crate::TempDir::new("keyring");
        let db_path = dir.0.join("monitor.db").to_string_lossy().into_owned();
        let k1 = Keyring::load_or_create(&db_path).unwrap();
        let ct = k1.seal("persisted-secret").unwrap();
        assert!(std::path::Path::new(&format!("{db_path}.key")).is_file());

        let k2 = Keyring::load_or_create(&db_path).unwrap();
        assert_eq!(k2.open(&ct), "persisted-secret");
    }
}
