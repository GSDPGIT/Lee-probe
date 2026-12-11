//! SQLite storage. A single writer connection behind a mutex: at a handful of
//! nodes reporting every few seconds, every statement on it is sub-millisecond.
//! The history charts, whose scans are not, read through a second connection.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, RwLock, TryLockError};

use anyhow::{Context, Result};
use chrono::{DateTime, Datelike, NaiveDate, NaiveTime, TimeZone, Utc};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use ring::hmac;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::runtime::RuntimeFlavor;
use tracing::{info, warn};

use crate::crypto::{Keyring, ENC_PREFIX};
use crate::recurring::Recurring;
use crate::zone::Zone;

/// Setting keys whose values are AEAD-encrypted at rest in SQLite and decrypted
/// into the in-memory settings cache on load.
pub const ENCRYPTED_SETTINGS: [&str; 12] = [
    "github_client_secret",
    "totp_secret",
    "register_key",
    "oidc_client_secret",
    "notify_telegram_token",
    "notify_webhook_url",
    "notify_webhook_headers",
    "vapid_private_key",
    "backup_s3_secret_key",
    "backup_webdav_password",
    "backup_telegram_token",
    "backup_passphrase",
];

fn is_encrypted_setting(key: &str) -> bool {
    ENCRYPTED_SETTINGS.contains(&key)
}

/// Visit protected settings and credential columns without exposing their contents in errors.
fn visit_encrypted_credentials(
    conn: &Connection,
    mut visit: impl FnMut(&str, &str) -> Result<()>,
) -> Result<()> {
    let settings = columns_of(conn, "setting")?;
    if settings.contains("key") && settings.contains("value") {
        for key in ENCRYPTED_SETTINGS {
            if let Some(value) = setting(conn, key)?.filter(|value| value.starts_with(ENC_PREFIX)) {
                visit("setting", &value)?;
            }
        }
    }
    for (table, columns) in [
        ("node", &["token"][..]),
        ("notify_channel", &["target", "secret"][..]),
        ("push_monitor", &["token_enc"][..]),
        ("status_subscriber", &["target_enc"][..]),
        ("ddns_rule", &["token_enc"][..]),
        ("webpush_sub", &["p256dh", "auth"][..]),
        ("webpush_subscription", &["p256dh", "auth"][..]),
    ] {
        let present = columns_of(conn, table)?;
        for column in columns.iter().filter(|column| present.contains(**column)) {
            let mut stmt = conn.prepare(&format!(
                "SELECT {column} FROM {table} WHERE {column} GLOB 'enc:v1:*'"
            ))?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                visit(table, row.get_ref(0)?.as_str()?)?;
            }
        }
    }
    Ok(())
}

fn check_encrypted_credentials(conn: &Connection, keyring: &Keyring) -> Result<()> {
    visit_encrypted_credentials(conn, |table, value| {
        if keyring.open_checked(value).is_err() {
            return Err(anyhow::Error::msg(crate::Shown(format!(
                "数据库 {table} 中的加密凭据无法验证，请核对数据库密钥"
            ))));
        }
        Ok(())
    })
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

/// The SQLite error code anywhere in `e`'s chain, to tell kinds of failure
/// apart by.
pub fn error_code(e: &anyhow::Error) -> Option<rusqlite::ErrorCode> {
    e.chain().find_map(|cause| cause.downcast_ref::<rusqlite::Error>()?.sqlite_error_code())
}

/// A string an agent reported, cut down to what may be shown. Control
/// characters break the panel's rows, and the characters markup is made of are
/// dropped because the value reaches a theme from a machine nobody has vouched
/// for: a theme that sets it as HTML would otherwise run a node's script in the
/// hub's origin, beside the administrator's session. No real OS name, kernel,
/// CPU model or host name contains any of them. `chars()` rather than bytes, so
/// the cut falls on a character boundary.
pub fn reported_text(raw: &str, max: usize) -> String {
    raw.chars().filter(|c| !c.is_control() && !matches!(c, '<' | '>' | '"' | '\'')).take(max).collect()
}

const READER_POOL: usize = 4;

pub enum Registration {
    Closed,
    WrongKey,
    Full,
    Created,
}

pub struct Db {
    /// A pool of read-only connections to the same file, for history charts,
    /// SLA summaries, and the latency matrix. Declared before `conn` so every
    /// reader closes before the writer: the last connection to close folds the
    /// WAL into the database file and deletes it, which a read-only handle
    /// cannot do. Empty for `:memory:`, which a second connection cannot open.
    readers: Vec<Mutex<Connection>>,
    /// Point lookups for credentials must not wait behind chart scans or
    /// force a commit of the telemetry batch.
    auth_reader: Option<Mutex<Connection>>,
    next_reader: AtomicUsize,
    wal_path: String,
    conn: Mutex<Connection>,
    keyring: Keyring,
    /// In-memory cache of every `setting` row so `get()` and `lookup()` perform
    /// zero disk I/O and never contend with `conn` or commit an open batch.
    settings: RwLock<HashMap<String, String>>,
    /// True whenever at least one WebAuthn passkey row exists, so `GET /api/me`
    /// never touches SQLite.
    has_passkeys: AtomicBool,
    /// Set when the reports' batch was rolled back; see [`Db::batch_lost`].
    lost: AtomicBool,
    /// Monotonic counter incremented on every batch rollback so concurrent
    /// report bookings unlocked from `App::readings` can detect a lost batch.
    rollback_gen: AtomicU64,
    /// Commits of the reports' batch failing one after another; see
    /// [`Db::settle`].
    failing: Recurring,
}

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 67108864;
-- 4 MiB per connection alongside the 64 MiB shared mmap window.
PRAGMA cache_size = -4096;
-- Without these the WAL grows to whatever the busiest minute needed and never
-- gives the space back: a hub is a long-running process on a small VPS.
PRAGMA wal_autocheckpoint = 256;
PRAGMA journal_size_limit = 1048576;

CREATE TABLE IF NOT EXISTS setting (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node (
  id            INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  -- The agent's credential, in the clear: the panel shows a node's install
  -- command whenever it is asked, so it has to be able to read it back.
  token         TEXT    NOT NULL UNIQUE,
  sort          INTEGER NOT NULL DEFAULT 0,
  public        INTEGER NOT NULL DEFAULT 1,
  price         REAL    NOT NULL DEFAULT 0,
  currency      TEXT    NOT NULL DEFAULT 'USD',
  billing_cycle TEXT    NOT NULL DEFAULT 'monthly',
  expires_at    TEXT,
  remark        TEXT    NOT NULL DEFAULT '',
  traffic_limit INTEGER NOT NULL DEFAULT 0,
  -- How the provider counts a GB: 1024 (GiB) or 1000. Bytes are stored as
  -- bytes either way; this decides only how the allowance is entered and how
  -- this node's traffic is written out.
  traffic_base  INTEGER NOT NULL DEFAULT 1024,
  traffic_mode  TEXT    NOT NULL DEFAULT 'sum',
  traffic_reset_day INTEGER NOT NULL DEFAULT 1,
  -- When on the reset day the allowance resets, in seconds from midnight, and
  -- the provider's IANA zone that day and the expiry date are counted in. Empty
  -- follows the hub's zone.
  traffic_reset_time INTEGER NOT NULL DEFAULT 0,
  billing_timezone TEXT NOT NULL DEFAULT '',
  hostname TEXT NOT NULL DEFAULT '', os TEXT NOT NULL DEFAULT '',
  kernel   TEXT NOT NULL DEFAULT '', arch TEXT NOT NULL DEFAULT '',
  virt     TEXT NOT NULL DEFAULT '', cpu_name TEXT NOT NULL DEFAULT '',
  cpu_cores INTEGER NOT NULL DEFAULT 0, mem_total INTEGER NOT NULL DEFAULT 0,
  swap_total INTEGER NOT NULL DEFAULT 0, disk_total INTEGER NOT NULL DEFAULT 0,
  agent_version TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '',
  ipv4 TEXT NOT NULL DEFAULT '', ipv6 TEXT NOT NULL DEFAULT '',
  -- Where the hub saw the node in the address family `ip` is not in, from the
  -- short connection an agent makes over it (`agent_ws::echo`).
  -- Empty until one has arrived, and left as it was when none does: the family
  -- it belongs to must still be held on an interface for it to be shown.
  ip_other TEXT NOT NULL DEFAULT '',
  -- ISO 3166-1 alpha-2, looked up from `country_ip` once per address. Empty
  -- until the lookup answers, and empty is what a node whose country nobody
  -- could tell stays: the public page just leaves the badge off.
  country TEXT NOT NULL DEFAULT '',
  -- The address `country` belongs to: a public interface address the agent
  -- reported, else `ip`. Empty when neither is public.
  country_ip TEXT NOT NULL DEFAULT '',
  -- The last answered pair `country_ip` / `country` before the current one;
  -- an address never answered does not displace it. A hello taken before
  -- every interface is up picks the other family, and the next one returns;
  -- the address returned to takes its answer back from here instead of
  -- waiting out the hourly lookup limit the detour spent.
  -- One pair suffices: a machine's sources are its v4, or the exit in front of
  -- it, and its v6.
  country_prev_ip TEXT NOT NULL DEFAULT '',
  country_prev TEXT NOT NULL DEFAULT '',
  -- Set in the panel. When not empty it is the country shown, in place of the
  -- looked-up one, which goes on updating underneath.
  country_pin TEXT NOT NULL DEFAULT '',
  -- RIR delegated registration country (ISO alpha-2 from RIPEstat) paired with
  -- `country_ip`, used to distinguish Native IP (RIR == Geo) from Broadcast / Non-Native IP.
  ip_rir_country TEXT NOT NULL DEFAULT '',
  -- Set in the panel and shown on the status page, where a theme may divide the
  -- node list by it. Empty is ungrouped. Not `group`, a reserved word.
  group_name TEXT NOT NULL DEFAULT '',
  -- Set in the panel and shown on the status page, unlike `remark`. Empty is
  -- none.
  public_remark TEXT NOT NULL DEFAULT '',
  -- Set in the panel, each replacing the address shown for its family. Empty
  -- means automatic. Panel only, like the reported addresses.
  ipv4_pin TEXT NOT NULL DEFAULT '', ipv6_pin TEXT NOT NULL DEFAULT '',
  -- Survives the disconnection it describes, unlike the in-memory live entry:
  -- an offline node's page is exactly where "since when" is worth reading.
  last_seen INTEGER NOT NULL DEFAULT 0,
  -- Opt-in, as the operator decides which machines are worth an alert.
  notify INTEGER NOT NULL DEFAULT 0,
  -- `last_seen` as of the offline alert, zero while none is outstanding. Stored
  -- rather than held in memory so that a hub restart neither repeats the alert
  -- nor loses the recovery that pairs with it.
  down_since INTEGER NOT NULL DEFAULT 0,
  mute_until INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT NOT NULL DEFAULT '',
  watch_targets TEXT NOT NULL DEFAULT '',
  probe_extra INTEGER NOT NULL DEFAULT 0,
  rbl_hits TEXT NOT NULL DEFAULT '',
  rbl_checked_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- Monotonic byte counters that survive both agent reboots and hub restarts.
CREATE TABLE IF NOT EXISTS traffic (
  node_id  INTEGER PRIMARY KEY REFERENCES node(id) ON DELETE CASCADE,
  boot_id  TEXT    NOT NULL DEFAULT '',
  last_rx  INTEGER NOT NULL DEFAULT 0,
  last_tx  INTEGER NOT NULL DEFAULT 0,
  total_rx INTEGER NOT NULL DEFAULT 0,
  total_tx INTEGER NOT NULL DEFAULT 0,
  month_rx INTEGER NOT NULL DEFAULT 0,
  month_tx INTEGER NOT NULL DEFAULT 0,
  month_start TEXT NOT NULL DEFAULT '',
  day_rx INTEGER NOT NULL DEFAULT 0,
  day_tx INTEGER NOT NULL DEFAULT 0,
  day_start TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS metric (
  node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  ts      INTEGER NOT NULL,
  cpu REAL NOT NULL,
  mem_used INTEGER NOT NULL, swap_used INTEGER NOT NULL, disk_used INTEGER NOT NULL,
  net_rx INTEGER NOT NULL, net_tx INTEGER NOT NULL,
  tcp INTEGER NOT NULL, udp INTEGER NOT NULL, procs INTEGER NOT NULL,
  net_rx_max INTEGER NOT NULL DEFAULT 0, net_tx_max INTEGER NOT NULL DEFAULT 0,
  cpu_max REAL NOT NULL DEFAULT 0,
  disk_read INTEGER NOT NULL DEFAULT 0, disk_write INTEGER NOT NULL DEFAULT 0,
  temp REAL NOT NULL DEFAULT 0, cpu_steal REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ping_task (
  id       INTEGER PRIMARY KEY,
  name     TEXT    NOT NULL,
  target   TEXT    NOT NULL,
  interval INTEGER NOT NULL DEFAULT 60,
  auto_join INTEGER NOT NULL DEFAULT 0,
  sort     INTEGER NOT NULL DEFAULT 0,
  kind     TEXT    NOT NULL DEFAULT 'tcp',
  expect_code INTEGER NOT NULL DEFAULT 0,
  expect_keyword TEXT NOT NULL DEFAULT '',
  last_cert_days INTEGER,
  last_status INTEGER,
  last_jitter INTEGER,
  card_pin INTEGER NOT NULL DEFAULT 0,
  chain    TEXT    NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS ping_node (
  task_id INTEGER NOT NULL REFERENCES ping_task(id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_ping_node_node ON ping_node(node_id, task_id);

-- Key order follows the only query there is: one node, one time window,
-- every probe. With task_id ahead of ts SQLite can seek to the node and no
-- further, then scans every record it ever kept -- see migrate_to_1.
CREATE TABLE IF NOT EXISTS ping_record (
  node_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
  ts INTEGER NOT NULL, latency INTEGER NOT NULL,
  PRIMARY KEY (node_id, ts, task_id)
) WITHOUT ROWID;

-- The hourly tier: charts wider than DETAIL_DAYS read these, and they outlive
-- the minute rows they are folded from. `ts` is the start of the hour, and a
-- row covers the minute rows stamped within it. Keyed like the tables above.
--
-- `minutes` counts the rows folded in and weights each average when buckets
-- spanning several hours merge them. Every column of `metric` is kept, whether
-- or not the chart returns it yet: a minute row is gone after DETAIL_DAYS, and
-- a column added here later would start empty.
CREATE TABLE IF NOT EXISTS metric_hour (
  node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  ts      INTEGER NOT NULL,
  minutes INTEGER NOT NULL,
  cpu REAL NOT NULL, cpu_max REAL NOT NULL,
  mem_used INTEGER NOT NULL, swap_used INTEGER NOT NULL, disk_used INTEGER NOT NULL,
  net_rx INTEGER NOT NULL, net_tx INTEGER NOT NULL,
  net_rx_max INTEGER NOT NULL, net_tx_max INTEGER NOT NULL,
  tcp INTEGER NOT NULL, udp INTEGER NOT NULL, procs INTEGER NOT NULL,
  disk_read INTEGER NOT NULL DEFAULT 0, disk_write INTEGER NOT NULL DEFAULT 0,
  temp REAL NOT NULL DEFAULT 0, cpu_steal REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, ts)
) WITHOUT ROWID;

-- `latency` is the median of the hour's answers and NULL when none arrived;
-- `lo` and `hi` bound them. `answered` weights the median when buckets merge.
--
-- Foreign keys, unlike `ping_record`: an earlier build run against this file
-- deletes nodes and probes knowing nothing of this table, and SQLite gives a
-- deleted id to the next one created, which would draw the deleted one's
-- hourly latency. The cascade clears the rows whichever build deletes.
CREATE TABLE IF NOT EXISTS ping_hour (
  node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES ping_task(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  answered INTEGER NOT NULL, lost INTEGER NOT NULL,
  latency INTEGER, lo INTEGER, hi INTEGER,
  PRIMARY KEY (node_id, ts, task_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session (
  token_hash     TEXT    PRIMARY KEY,
  expires_at     INTEGER NOT NULL,
  user_id        INTEGER NOT NULL DEFAULT 0,
  username       TEXT    NOT NULL DEFAULT '',
  role           TEXT    NOT NULL DEFAULT 'admin',
  allowed_groups TEXT    NOT NULL DEFAULT '',
  source         TEXT    NOT NULL DEFAULT '',
  source_id      TEXT    NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS notify_channel (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  kind       TEXT    NOT NULL,
  target     TEXT    NOT NULL,
  secret     TEXT    NOT NULL DEFAULT '',
  groups     TEXT    NOT NULL DEFAULT '',
  events     TEXT    NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS passkey (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  cred_id    TEXT    NOT NULL UNIQUE,
  alg        INTEGER NOT NULL,
  public_key BLOB    NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alert_log (
  id           INTEGER PRIMARY KEY,
  created_at   INTEGER NOT NULL,
  event        TEXT    NOT NULL,
  node_name    TEXT    NOT NULL DEFAULT '',
  channel_id   INTEGER NOT NULL DEFAULT 0,
  channel_name TEXT    NOT NULL DEFAULT '',
  channel_kind TEXT    NOT NULL DEFAULT '',
  title        TEXT    NOT NULL DEFAULT '',
  message      TEXT    NOT NULL DEFAULT '',
  status       TEXT    NOT NULL DEFAULT 'ok',
  http_code    INTEGER NOT NULL DEFAULT 0,
  error_msg    TEXT    NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS status_page (
  id            INTEGER PRIMARY KEY,
  slug          TEXT    NOT NULL UNIQUE,
  title         TEXT    NOT NULL,
  subtitle      TEXT    NOT NULL DEFAULT '',
  logo_url      TEXT    NOT NULL DEFAULT '',
  groups        TEXT    NOT NULL DEFAULT '',
  node_ids      TEXT    NOT NULL DEFAULT '',
  show_hardware INTEGER NOT NULL DEFAULT 0,
  show_matrix   INTEGER NOT NULL DEFAULT 1,
  custom_domain TEXT    NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS incident (
  id          INTEGER PRIMARY KEY,
  title       TEXT    NOT NULL,
  body        TEXT    NOT NULL DEFAULT '',
  severity    TEXT    NOT NULL DEFAULT 'warning',
  status      TEXT    NOT NULL DEFAULT 'investigating',
  page_slug   TEXT    NOT NULL DEFAULT '',
  node_ids    TEXT    NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  resolved_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS api_key (
  id           INTEGER PRIMARY KEY,
  name         TEXT    NOT NULL,
  prefix       TEXT    NOT NULL,
  key_hash     TEXT    NOT NULL UNIQUE,
  scopes       TEXT    NOT NULL DEFAULT 'read',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS metric_chunk (
  node_id   INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  hour_ts   INTEGER NOT NULL,
  samples   INTEGER NOT NULL,
  data      BLOB    NOT NULL,
  PRIMARY KEY (node_id, hour_ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS domain_watch (
  id            INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  domain        TEXT    NOT NULL,
  port          INTEGER NOT NULL DEFAULT 443,
  expect_dns    TEXT    NOT NULL DEFAULT '',
  interval_secs INTEGER NOT NULL DEFAULT 3600,
  domain_days   INTEGER,
  cert_days     INTEGER,
  chain_ok      INTEGER,
  dns_ok        INTEGER,
  resolved_ips  TEXT    NOT NULL DEFAULT '',
  last_error    TEXT    NOT NULL DEFAULT '',
  last_check_at INTEGER NOT NULL DEFAULT 0,
  alert_days    INTEGER NOT NULL DEFAULT 14,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS push_monitor (
  id            INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  token_enc     TEXT    NOT NULL,
  token_hash    TEXT    NOT NULL UNIQUE,
  group_name    TEXT    NOT NULL DEFAULT '',
  interval_secs INTEGER NOT NULL DEFAULT 300,
  grace_secs    INTEGER NOT NULL DEFAULT 60,
  last_push_at  INTEGER NOT NULL DEFAULT 0,
  last_status   TEXT    NOT NULL DEFAULT 'pending',
  last_ping_ms  INTEGER,
  last_msg      TEXT    NOT NULL DEFAULT '',
  down_since    INTEGER NOT NULL DEFAULT 0,
  notify        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  public        INTEGER NOT NULL DEFAULT 0,
  node_id       INTEGER,
  chain         TEXT    NOT NULL DEFAULT '',
  fail_streak   INTEGER NOT NULL DEFAULT 0,
  alert_after   INTEGER NOT NULL DEFAULT 3
);

CREATE TABLE IF NOT EXISTS push_sample (
  monitor_id INTEGER NOT NULL REFERENCES push_monitor(id) ON DELETE CASCADE,
  ts         INTEGER NOT NULL,
  ok         INTEGER NOT NULL,
  ping_ms    INTEGER,
  msg        TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (monitor_id, ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS panel_user (
  id             INTEGER PRIMARY KEY,
  username       TEXT    NOT NULL UNIQUE,
  password_hash  TEXT    NOT NULL,
  role           TEXT    NOT NULL DEFAULT 'viewer',
  allowed_groups TEXT    NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL,
  last_login_at  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS status_subscriber (
  id          INTEGER PRIMARY KEY,
  page_slug   TEXT    NOT NULL,
  kind        TEXT    NOT NULL DEFAULT 'webhook',
  target_enc  TEXT    NOT NULL,
  target_mask TEXT    NOT NULL,
  source_hash TEXT    NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ddns_rule (
  id           INTEGER PRIMARY KEY,
  node_id      INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  provider     TEXT    NOT NULL DEFAULT 'cloudflare',
  zone_id      TEXT    NOT NULL DEFAULT '',
  record_name  TEXT    NOT NULL,
  token_enc    TEXT    NOT NULL,
  ip_mode      TEXT    NOT NULL DEFAULT 'ipv4',
  last_ip      TEXT    NOT NULL DEFAULT '',
  last_sync_at INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT    NOT NULL DEFAULT '',
  enabled      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webpush_sub (
  id          INTEGER PRIMARY KEY,
  scope       TEXT    NOT NULL DEFAULT 'admin',
  endpoint    TEXT    NOT NULL UNIQUE,
  p256dh      TEXT    NOT NULL,
  auth        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webpush_subscription (
  id           INTEGER PRIMARY KEY,
  scope        TEXT    NOT NULL,
  endpoint     TEXT    NOT NULL,
  p256dh       TEXT    NOT NULL,
  auth         TEXT    NOT NULL,
  admin_session TEXT   NOT NULL DEFAULT '',
  source_hash  TEXT    NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  UNIQUE(scope, endpoint)
);

CREATE TABLE IF NOT EXISTS agent_event (
  node_id      INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  event_key    TEXT NOT NULL,
  detail       TEXT NOT NULL DEFAULT '',
  received_at  INTEGER NOT NULL,
  PRIMARY KEY (node_id, kind, event_key)
) WITHOUT ROWID;
"#;

/// Schema revision this build expects, stamped into `PRAGMA user_version`.
/// Increment it and add a `migrate_to_N` when the schema changes under a
/// database already in service. Every migration must be:
///
/// - Additive: a new column carries a default, and no column an earlier build
///   reads is renamed or dropped. install-hub.sh rolls a hub that fails to start
///   back to the previous binary, which then runs on the migrated file.
/// - Safe to run twice: an earlier build stamps its own, lower version into a
///   newer file, and the next upgrade runs the migration again.
///
/// A new column goes into `SCHEMA` as well, for fresh files, but an index on it
/// cannot: `open` runs `SCHEMA` before migrating, and on an older file the
/// column is not there yet. `an_upgraded_release_matches_a_fresh_database`
/// holds every migration to these rules, starting from v1.0.0's schema.
const SCHEMA_VERSION: i64 = 25;

/// Adds a column older databases lack. A duplicate column indicates the
/// migration has already run; every other error must propagate.
fn add_column(conn: &Connection, table: &str, column: &str) -> Result<()> {
    match conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {column}"), []) {
        Ok(_) => Ok(()),
        Err(e) if e.to_string().contains("duplicate column name") => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// True when `table`'s stored DDL contains `needle`, which is how a migration
/// determines the shape of the database it inherited.
fn schema_mentions(conn: &Connection, table: &str, needle: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE name=?1 AND sql LIKE ?2",
        params![table, format!("%{needle}%")],
        |r| r.get::<_, i64>(0),
    )? > 0)
}

/// One table's column names. `table` is always a [`TABLES`] entry rather than
/// caller-supplied, which is why it can be formatted into the pragma.
fn columns_of(conn: &Connection, table: &str) -> Result<HashSet<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt.query_map([], |r| r.get::<_, String>(1))?;
    Ok(names.collect::<Result<_, _>>()?)
}

/// Everything accumulated before a version was recorded. Runs once, on a
/// database predating the stamp.
fn migrate_to_1(conn: &Connection) -> Result<()> {
    for column in [
        "day_rx INTEGER NOT NULL DEFAULT 0",
        "day_tx INTEGER NOT NULL DEFAULT 0",
        "day_start TEXT NOT NULL DEFAULT ''",
    ] {
        add_column(conn, "traffic", column)?;
    }
    for column in [
        "ipv4 TEXT NOT NULL DEFAULT ''",
        "ipv6 TEXT NOT NULL DEFAULT ''",
        "last_seen INTEGER NOT NULL DEFAULT 0",
    ] {
        add_column(conn, "node", column)?;
    }
    // The column held a sha256 of the token and now holds the token itself.
    // Databases predating the change retain digests no agent can present, so
    // those nodes require a new token issued from the panel.
    let node_cols = columns_of(conn, "node")?;
    if node_cols.contains("token_hash") && !node_cols.contains("token") {
        conn.execute("ALTER TABLE node RENAME COLUMN token_hash TO token", [])?;
        info!("renamed node.token_hash to node.token; existing nodes need a fresh token");
    }
    // Reordering a key requires rebuilding the table; CREATE TABLE IF NOT EXISTS
    // leaves an existing one untouched. The old order placed task_id between the
    // node and the timestamp, so the chart query scanned a node's entire history
    // to answer for one hour of it: 42 ms against 0.8 ms at a month of
    // retention.
    if schema_mentions(conn, "ping_record", "(node_id, task_id, ts)")? {
        conn.execute_batch(
            "CREATE TABLE ping_record_rekeyed (
               node_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
               ts INTEGER NOT NULL, latency INTEGER NOT NULL,
               PRIMARY KEY (node_id, ts, task_id)
             ) WITHOUT ROWID;
             INSERT INTO ping_record_rekeyed SELECT * FROM ping_record;
             DROP TABLE ping_record;
             ALTER TABLE ping_record_rekeyed RENAME TO ping_record;",
        )?;
        info!("rebuilt ping_record on a key the latency chart can seek");
    }
    Ok(())
}

/// `metric.load1` was written on every history row and read by nothing: the card
/// draws the live `load` array from the report, and no chart draws load from
/// history. Dropping it recovers 21% of what the five unread columns cost, and
/// it is the only one the hub can lose without also losing a figure the UI
/// displays.
///
/// The column is `NOT NULL` with no default, so this migration is mandatory:
/// without it every metric insert this build makes violates the constraint.
fn migrate_to_2(conn: &Connection) -> Result<()> {
    if schema_mentions(conn, "metric", "load1")? {
        conn.execute("ALTER TABLE metric DROP COLUMN load1", [])?;
        info!("dropped metric.load1; nothing read it");
    }
    Ok(())
}

fn migrate_to_3(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "country TEXT NOT NULL DEFAULT ''")
}

fn migrate_to_4(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "notify INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "node", "down_since INTEGER NOT NULL DEFAULT 0")
}

/// Every country stored until now was looked up from `ip`. Recording that
/// keeps the badge of a node whose lookup address is still `ip`, and has a node
/// whose public interface address now takes precedence looked up again at its
/// next hello. The columns set by hand start empty: automatic.
fn migrate_to_5(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "country_ip TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "node", "country_pin TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "node", "ipv4_pin TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "node", "ipv6_pin TEXT NOT NULL DEFAULT ''")?;
    conn.execute("UPDATE node SET country_ip = ip WHERE country != ''", [])?;
    Ok(())
}

fn migrate_to_6(conn: &Connection) -> Result<()> {
    add_column(conn, "ping_task", "auto_join INTEGER NOT NULL DEFAULT 0")
}

fn migrate_to_7(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "group_name TEXT NOT NULL DEFAULT ''")
}

fn migrate_to_8(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "country_prev_ip TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "node", "country_prev TEXT NOT NULL DEFAULT ''")
}

/// Every existing probe ties at 0, so `ORDER BY sort, id` keeps the id order an
/// upgraded database listed them in.
fn migrate_to_9(conn: &Connection) -> Result<()> {
    add_column(conn, "ping_task", "sort INTEGER NOT NULL DEFAULT 0")
}

/// Rows written before the peak existed hold 0, which `Db::metrics` reads as
/// the row's mean rather than rewriting every row of history here.
fn migrate_to_10(conn: &Connection) -> Result<()> {
    add_column(conn, "metric", "net_rx_max INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "metric", "net_tx_max INTEGER NOT NULL DEFAULT 0")
}

/// The hourly tier, and the peak CPU the minute rows begin to carry. A file in
/// service already has both tables, since `open` runs `SCHEMA` first; a backup
/// from an earlier release does not, and restoring one would leave every rollup
/// failing until the next restart.
fn migrate_to_11(conn: &Connection) -> Result<()> {
    add_column(conn, "metric", "cpu_max REAL NOT NULL DEFAULT 0")?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS metric_hour (
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           ts      INTEGER NOT NULL,
           minutes INTEGER NOT NULL,
           cpu REAL NOT NULL, cpu_max REAL NOT NULL,
           mem_used INTEGER NOT NULL, swap_used INTEGER NOT NULL, disk_used INTEGER NOT NULL,
           net_rx INTEGER NOT NULL, net_tx INTEGER NOT NULL,
           net_rx_max INTEGER NOT NULL, net_tx_max INTEGER NOT NULL,
           tcp INTEGER NOT NULL, udp INTEGER NOT NULL, procs INTEGER NOT NULL,
           PRIMARY KEY (node_id, ts)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS ping_hour (
           node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           task_id INTEGER NOT NULL REFERENCES ping_task(id) ON DELETE CASCADE,
           ts INTEGER NOT NULL,
           answered INTEGER NOT NULL, lost INTEGER NOT NULL,
           latency INTEGER, lo INTEGER, hi INTEGER,
           PRIMARY KEY (node_id, ts, task_id)
         ) WITHOUT ROWID;",
    )?;
    Ok(())
}

fn migrate_to_12(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "public_remark TEXT NOT NULL DEFAULT ''")
}

fn migrate_to_13(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "ip_other TEXT NOT NULL DEFAULT ''")
}

fn migrate_to_14(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "traffic_reset_time INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "node", "billing_timezone TEXT NOT NULL DEFAULT ''")
}

fn migrate_to_15(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "traffic_base INTEGER NOT NULL DEFAULT 1024")
}

fn migrate_to_16(conn: &Connection) -> Result<()> {
    for table in ["metric", "metric_hour"] {
        for column in [
            "disk_read INTEGER NOT NULL DEFAULT 0",
            "disk_write INTEGER NOT NULL DEFAULT 0",
            "temp REAL NOT NULL DEFAULT 0",
            "cpu_steal REAL NOT NULL DEFAULT 0",
        ] {
            add_column(conn, table, column)?;
        }
    }
    for column in [
        "kind TEXT NOT NULL DEFAULT 'tcp'",
        "expect_code INTEGER NOT NULL DEFAULT 0",
        "expect_keyword TEXT NOT NULL DEFAULT ''",
        "last_cert_days INTEGER",
        "last_status INTEGER",
    ] {
        add_column(conn, "ping_task", column)?;
    }
    conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_ping_node_node ON ping_node(node_id, task_id);")?;
    Ok(())
}

/// v3.0: maintenance mute windows, probe jitter, named notification channels,
/// and WebAuthn passkeys.
fn migrate_to_17(conn: &Connection) -> Result<()> {
    add_column(conn, "node", "mute_until INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "ping_task", "last_jitter INTEGER")?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS notify_channel (
           id         INTEGER PRIMARY KEY,
           name       TEXT    NOT NULL,
           kind       TEXT    NOT NULL,
           target     TEXT    NOT NULL,
           secret     TEXT    NOT NULL DEFAULT '',
           groups     TEXT    NOT NULL DEFAULT '',
           events     TEXT    NOT NULL DEFAULT '',
           enabled    INTEGER NOT NULL DEFAULT 1,
           created_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS passkey (
           id         INTEGER PRIMARY KEY,
           name       TEXT    NOT NULL,
           cred_id    TEXT    NOT NULL UNIQUE,
           alg        INTEGER NOT NULL,
           public_key BLOB    NOT NULL,
           sign_count INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           last_used  INTEGER NOT NULL DEFAULT 0
         );",
    )?;
    Ok(())
}

/// v4.0: envelope encryption at rest (`Keyring`), O(1) `node.token_hash`
/// index, node service/route/unlock config columns, alert audit logs, public
/// status pages, incidents, and scoped API keys.
fn migrate_to_18(conn: &Connection, keyring: &Keyring) -> Result<()> {
    add_column(conn, "node", "token_hash TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "node", "watch_targets TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "node", "probe_extra INTEGER NOT NULL DEFAULT 0")?;

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS alert_log (
           id           INTEGER PRIMARY KEY,
           created_at   INTEGER NOT NULL,
           event        TEXT    NOT NULL,
           node_name    TEXT    NOT NULL DEFAULT '',
           channel_id   INTEGER NOT NULL DEFAULT 0,
           channel_name TEXT    NOT NULL DEFAULT '',
           channel_kind TEXT    NOT NULL DEFAULT '',
           title        TEXT    NOT NULL DEFAULT '',
           message      TEXT    NOT NULL DEFAULT '',
           status       TEXT    NOT NULL DEFAULT 'ok',
           http_code    INTEGER NOT NULL DEFAULT 0,
           error_msg    TEXT    NOT NULL DEFAULT ''
         );
         CREATE TABLE IF NOT EXISTS status_page (
           id            INTEGER PRIMARY KEY,
           slug          TEXT    NOT NULL UNIQUE,
           title         TEXT    NOT NULL,
           subtitle      TEXT    NOT NULL DEFAULT '',
           logo_url      TEXT    NOT NULL DEFAULT '',
           groups        TEXT    NOT NULL DEFAULT '',
           node_ids      TEXT    NOT NULL DEFAULT '',
           show_hardware INTEGER NOT NULL DEFAULT 0,
           show_matrix   INTEGER NOT NULL DEFAULT 1,
           created_at    INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS incident (
           id          INTEGER PRIMARY KEY,
           title       TEXT    NOT NULL,
           body        TEXT    NOT NULL DEFAULT '',
           severity    TEXT    NOT NULL DEFAULT 'warning',
           status      TEXT    NOT NULL DEFAULT 'investigating',
           page_slug   TEXT    NOT NULL DEFAULT '',
           node_ids    TEXT    NOT NULL DEFAULT '',
           created_at  INTEGER NOT NULL,
           updated_at  INTEGER NOT NULL,
           resolved_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS api_key (
           id           INTEGER PRIMARY KEY,
           name         TEXT    NOT NULL,
           prefix       TEXT    NOT NULL,
           key_hash     TEXT    NOT NULL UNIQUE,
           scopes       TEXT    NOT NULL DEFAULT 'read',
           created_at   INTEGER NOT NULL,
           last_used_at INTEGER NOT NULL DEFAULT 0
         );",
    )?;

    let nodes: Vec<(i64, String, String)> = conn
        .prepare("SELECT id, token, token_hash FROM node")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, stored_token, existing_hash) in nodes {
        let plain = keyring.open(&stored_token);
        let want_hash = if plain.is_empty() { existing_hash.clone() } else { sha256_hex(&plain) };
        let want_token = if plain.is_empty() || stored_token.starts_with(ENC_PREFIX) {
            stored_token.clone()
        } else {
            keyring.seal(&plain)?
        };
        if want_token != stored_token || want_hash != existing_hash {
            conn.execute(
                "UPDATE node SET token = ?2, token_hash = ?3 WHERE id = ?1",
                params![id, want_token, want_hash],
            )?;
        }
    }

    for key in ENCRYPTED_SETTINGS {
        if let Some(val) = setting(conn, key)? {
            if !val.is_empty() && !val.starts_with(ENC_PREFIX) {
                put_setting(conn, key, &keyring.seal(&val)?)?;
            }
        }
    }

    let channels: Vec<(i64, String, String)> = conn
        .prepare("SELECT id, target, secret FROM notify_channel")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, target, secret) in channels {
        let sealed_target = if target.is_empty() || target.starts_with(ENC_PREFIX) {
            None
        } else {
            Some(keyring.seal(&target)?)
        };
        let sealed_secret = if secret.is_empty() || secret.starts_with(ENC_PREFIX) {
            None
        } else {
            Some(keyring.seal(&secret)?)
        };
        if sealed_target.is_some() || sealed_secret.is_some() {
            conn.execute(
                "UPDATE notify_channel SET target = ?2, secret = ?3 WHERE id = ?1",
                params![
                    id,
                    sealed_target.as_deref().unwrap_or(&target),
                    sealed_secret.as_deref().unwrap_or(&secret),
                ],
            )?;
        }
    }

    Ok(())
}

/// Brings a database already in service up to `SCHEMA_VERSION` and stamps it.
/// `from` is its current version, so a fresh file passes `SCHEMA_VERSION` and
/// receives only the stamp.
///
/// One transaction covers every step and the stamp. SQLite rolls back schema
/// changes and `user_version` alike, so a failure part-way -- a full disk, a
/// killed process -- leaves the file at the version it started from rather than
/// between two.
///
/// Restoring a backup also arrives here: the copy carries its own version and
/// requires the same migrations a restart would have run.
fn migrate(conn: &Connection, from: i64, keyring: &Keyring) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    if from < 1 {
        migrate_to_1(&tx)?;
    }
    if from < 2 {
        migrate_to_2(&tx)?;
    }
    if from < 3 {
        migrate_to_3(&tx)?;
    }
    if from < 4 {
        migrate_to_4(&tx)?;
    }
    if from < 5 {
        migrate_to_5(&tx)?;
    }
    if from < 6 {
        migrate_to_6(&tx)?;
    }
    if from < 7 {
        migrate_to_7(&tx)?;
    }
    if from < 8 {
        migrate_to_8(&tx)?;
    }
    if from < 9 {
        migrate_to_9(&tx)?;
    }
    if from < 10 {
        migrate_to_10(&tx)?;
    }
    if from < 11 {
        migrate_to_11(&tx)?;
    }
    if from < 12 {
        migrate_to_12(&tx)?;
    }
    if from < 13 {
        migrate_to_13(&tx)?;
    }
    if from < 14 {
        migrate_to_14(&tx)?;
    }
    if from < 15 {
        migrate_to_15(&tx)?;
    }
    if from < 16 {
        migrate_to_16(&tx)?;
    }
    if from < 17 {
        migrate_to_17(&tx)?;
    }
    if from < 18 {
        migrate_to_18(&tx, keyring)?;
    }
    if from < 19 {
        migrate_to_19(&tx, keyring)?;
    }
    if from < 20 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS webpush_subscription (
  id           INTEGER PRIMARY KEY,
  scope        TEXT    NOT NULL,
  endpoint     TEXT    NOT NULL,
  p256dh       TEXT    NOT NULL,
  auth         TEXT    NOT NULL,
  admin_session TEXT   NOT NULL DEFAULT '',
  source_hash  TEXT    NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  UNIQUE(scope, endpoint)
);
             INSERT OR IGNORE INTO webpush_subscription(id, scope, endpoint, p256dh, auth, created_at)
             SELECT id, 'status:' || scope, endpoint, p256dh, auth, created_at
             FROM webpush_sub WHERE scope <> 'admin'
               AND NOT EXISTS (SELECT 1 FROM setting WHERE key = 'webpush_scope_migrated');
             DELETE FROM webpush_sub WHERE scope = 'admin';",
        )?;
        put_setting(&tx, "webpush_scope_migrated", "1")?;
        add_column(&tx, "session", "source TEXT NOT NULL DEFAULT ''")?;
        add_column(&tx, "session", "source_id TEXT NOT NULL DEFAULT ''")?;
        tx.execute("DELETE FROM session WHERE source = ''", [])?;
        if setting(&tx, "register_key_hash")?.is_none() && setting(&tx, "register_key")?.is_some() {
            put_setting(&tx, "register_key", "")?;
            put_setting(&tx, "register_until", "0")?;
        }
    }
    if from < 21 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS agent_event (
  node_id      INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  event_key    TEXT NOT NULL,
  detail       TEXT NOT NULL DEFAULT '',
  received_at  INTEGER NOT NULL,
  PRIMARY KEY (node_id, kind, event_key)
) WITHOUT ROWID;",
        )?;
    }
    if from < 22 {
        let key = "github_client_secret";
        if let Some(secret) = setting(&tx, key)?.filter(|secret| !secret.is_empty() && !secret.starts_with(ENC_PREFIX)) {
            put_setting(&tx, key, &keyring.seal(&secret)?)?;
        }
    }
    if from < 23 {
        add_column(&tx, "status_subscriber", "source_hash TEXT NOT NULL DEFAULT ''")?;
        if !columns_of(&tx, "webpush_subscription")?.is_empty() {
            add_column(&tx, "webpush_subscription", "source_hash TEXT NOT NULL DEFAULT ''")?;
        }
    }
    if from < 24 {
        if !columns_of(&tx, "ping_task")?.is_empty() {
            for column in [
                "card_pin INTEGER NOT NULL DEFAULT 0",
                "chain TEXT NOT NULL DEFAULT ''",
            ] {
                add_column(&tx, "ping_task", column)?;
            }
        }
        if !columns_of(&tx, "push_monitor")?.is_empty() {
            for column in [
                "public INTEGER NOT NULL DEFAULT 0",
                "node_id INTEGER",
                "chain TEXT NOT NULL DEFAULT ''",
                "fail_streak INTEGER NOT NULL DEFAULT 0",
                "alert_after INTEGER NOT NULL DEFAULT 3",
            ] {
                add_column(&tx, "push_monitor", column)?;
            }
        }
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS push_sample (
  monitor_id INTEGER NOT NULL REFERENCES push_monitor(id) ON DELETE CASCADE,
  ts         INTEGER NOT NULL,
  ok         INTEGER NOT NULL,
  ping_ms    INTEGER,
  msg        TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (monitor_id, ts)
) WITHOUT ROWID;",
        )?;
    }
    if from < 25 && !columns_of(&tx, "node")?.is_empty() {
        add_column(&tx, "node", "ip_rir_country TEXT NOT NULL DEFAULT ''")?;
    }
    if columns_of(&tx, "node")?.contains("token_hash") {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_node_token_hash ON node(token_hash);",
        )?;
    }
    if columns_of(&tx, "status_page")?.contains("custom_domain") {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_status_page_domain ON status_page(custom_domain);",
        )?;
    }
    if columns_of(&tx, "push_monitor")?.contains("token_hash") {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_push_monitor_token ON push_monitor(token_hash);",
        )?;
    }
    if columns_of(&tx, "status_subscriber")?.contains("source_hash") {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_status_subscriber_source ON status_subscriber(source_hash);",
        )?;
    }
    if columns_of(&tx, "webpush_subscription")?.contains("source_hash") {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_webpush_subscription_source ON webpush_subscription(source_hash);",
        )?;
    }
    tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    tx.commit()?;
    Ok(())
}

/// v5.0: Gorilla TSDB chunk table, domain RDAP/TLS/DNS watches, passive push
/// monitors, multi-user RBAC, status page custom domains & subscriber webhooks,
/// native DDNS rules, VAPID Web Push subscriptions, and node RBL columns.
fn migrate_to_19(conn: &Connection, keyring: &Keyring) -> Result<()> {
    add_column(conn, "node", "rbl_hits TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "node", "rbl_checked_at INTEGER NOT NULL DEFAULT 0")?;

    add_column(conn, "session", "user_id INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "session", "username TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "session", "role TEXT NOT NULL DEFAULT 'admin'")?;
    add_column(conn, "session", "allowed_groups TEXT NOT NULL DEFAULT ''")?;

    add_column(conn, "status_page", "custom_domain TEXT NOT NULL DEFAULT ''")?;

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS metric_chunk (
           node_id   INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           hour_ts   INTEGER NOT NULL,
           samples   INTEGER NOT NULL,
           data      BLOB    NOT NULL,
           PRIMARY KEY (node_id, hour_ts)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS domain_watch (
           id            INTEGER PRIMARY KEY,
           name          TEXT    NOT NULL,
           domain        TEXT    NOT NULL,
           port          INTEGER NOT NULL DEFAULT 443,
           expect_dns    TEXT    NOT NULL DEFAULT '',
           interval_secs INTEGER NOT NULL DEFAULT 3600,
           domain_days   INTEGER,
           cert_days     INTEGER,
           chain_ok      INTEGER,
           dns_ok        INTEGER,
           resolved_ips  TEXT    NOT NULL DEFAULT '',
           last_error    TEXT    NOT NULL DEFAULT '',
           last_check_at INTEGER NOT NULL DEFAULT 0,
           alert_days    INTEGER NOT NULL DEFAULT 14,
           created_at    INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS push_monitor (
           id            INTEGER PRIMARY KEY,
           name          TEXT    NOT NULL,
           token_enc     TEXT    NOT NULL,
           token_hash    TEXT    NOT NULL UNIQUE,
           group_name    TEXT    NOT NULL DEFAULT '',
           interval_secs INTEGER NOT NULL DEFAULT 300,
           grace_secs    INTEGER NOT NULL DEFAULT 60,
           last_push_at  INTEGER NOT NULL DEFAULT 0,
           last_status   TEXT    NOT NULL DEFAULT 'pending',
           last_ping_ms  INTEGER,
           last_msg      TEXT    NOT NULL DEFAULT '',
           down_since    INTEGER NOT NULL DEFAULT 0,
           notify        INTEGER NOT NULL DEFAULT 1,
           created_at    INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS panel_user (
           id             INTEGER PRIMARY KEY,
           username       TEXT    NOT NULL UNIQUE,
           password_hash  TEXT    NOT NULL,
           role           TEXT    NOT NULL DEFAULT 'viewer',
           allowed_groups TEXT    NOT NULL DEFAULT '',
           created_at     INTEGER NOT NULL,
           last_login_at  INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS status_subscriber (
           id          INTEGER PRIMARY KEY,
           page_slug   TEXT    NOT NULL,
           kind        TEXT    NOT NULL DEFAULT 'webhook',
           target_enc  TEXT    NOT NULL,
           target_mask TEXT    NOT NULL,
           source_hash TEXT    NOT NULL DEFAULT '',
           created_at  INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS ddns_rule (
           id           INTEGER PRIMARY KEY,
           node_id      INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
           provider     TEXT    NOT NULL DEFAULT 'cloudflare',
           zone_id      TEXT    NOT NULL DEFAULT '',
           record_name  TEXT    NOT NULL,
           token_enc    TEXT    NOT NULL,
           ip_mode      TEXT    NOT NULL DEFAULT 'ipv4',
           last_ip      TEXT    NOT NULL DEFAULT '',
           last_sync_at INTEGER NOT NULL DEFAULT 0,
           last_error   TEXT    NOT NULL DEFAULT '',
           enabled      INTEGER NOT NULL DEFAULT 1,
           created_at   INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS webpush_sub (
           id          INTEGER PRIMARY KEY,
           scope       TEXT    NOT NULL DEFAULT 'admin',
           endpoint    TEXT    NOT NULL UNIQUE,
           p256dh      TEXT    NOT NULL,
           auth        TEXT    NOT NULL,
           created_at  INTEGER NOT NULL
         );",
    )?;

    for key in ENCRYPTED_SETTINGS {
        if let Some(val) = setting(conn, key)? {
            if !val.is_empty() && !val.starts_with(ENC_PREFIX) {
                put_setting(conn, key, &keyring.seal(&val)?)?;
            }
        }
    }

    Ok(())
}

/// Every table this build keeps.
const TABLES: [&str; 26] = [
    "setting",
    "node",
    "traffic",
    "metric",
    "ping_task",
    "ping_node",
    "ping_record",
    "session",
    "metric_hour",
    "ping_hour",
    "notify_channel",
    "passkey",
    "alert_log",
    "status_page",
    "incident",
    "api_key",
    "metric_chunk",
    "domain_watch",
    "push_monitor",
    "push_sample",
    "panel_user",
    "status_subscriber",
    "ddns_rule",
    "webpush_sub",
    "webpush_subscription",
    "agent_event",
];

/// Tables added by migrations after v1.0.0. A backup taken before they existed
/// lacks them and is still restored by this build.
const ADDED_TABLES: [&str; 18] = [
    "metric_hour",
    "ping_hour",
    "notify_channel",
    "passkey",
    "alert_log",
    "status_page",
    "incident",
    "api_key",
    "metric_chunk",
    "domain_watch",
    "push_monitor",
    "push_sample",
    "panel_user",
    "status_subscriber",
    "ddns_rule",
    "webpush_sub",
    "webpush_subscription",
    "agent_event",
];

/// One node's stored configuration and last known facts.
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct Node {
    #[serde(default)]
    pub id: i64,
    pub name: String,
    #[serde(default = "yes")]
    pub public: bool,
    #[serde(default)]
    pub sort: i64,
    #[serde(default)]
    pub price: f64,
    #[serde(default = "usd")]
    pub currency: String,
    #[serde(default = "monthly")]
    pub billing_cycle: String,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub remark: String,
    /// Set in the panel for visitors to read, beside `remark`, which they never
    /// see. Empty is none.
    #[serde(default)]
    pub public_remark: String,
    /// Monthly allowance in bytes; 0 means unmetered.
    #[serde(default)]
    pub traffic_limit: i64,
    /// Bytes in the provider's KB: 1000 or 1024. Read back as 1024 unless 1000.
    #[serde(default = "binary")]
    pub traffic_base: u32,
    /// How the allowance is counted: sum, max, up or down.
    #[serde(default = "sum")]
    pub traffic_mode: String,
    #[serde(default = "one")]
    pub traffic_reset_day: u32,
    /// Seconds from midnight on the reset day, in `billing_timezone`.
    #[serde(default)]
    pub traffic_reset_time: u32,
    /// The provider's IANA zone, which the reset and the expiry date follow.
    /// Empty follows the hub's.
    #[serde(default)]
    pub billing_timezone: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub kernel: String,
    #[serde(default)]
    pub arch: String,
    #[serde(default)]
    pub virt: String,
    #[serde(default)]
    pub cpu_name: String,
    #[serde(default)]
    pub cpu_cores: i64,
    #[serde(default)]
    pub mem_total: i64,
    #[serde(default)]
    pub swap_total: i64,
    #[serde(default)]
    pub disk_total: i64,
    #[serde(default)]
    pub agent_version: String,
    #[serde(default)]
    pub ip: String,
    /// Likewise the address the hub saw, in the family `ip` is not; see the
    /// column.
    #[serde(default)]
    pub ip_other: String,
    /// Reported by the agent from its own interfaces, unlike `ip`, which is
    /// merely the address the agent's connection originated from.
    #[serde(default)]
    pub ipv4: String,
    #[serde(default)]
    pub ipv6: String,
    /// ISO 3166-1 alpha-2, uppercase, or empty when unknown; see
    /// `agent_ws::country_source` for the address it is looked up from. Public:
    /// it appears on the status page beside the node's name.
    #[serde(default)]
    pub country: String,
    /// Set in the panel: two uppercase letters, or empty for the looked-up
    /// `country`. What the status page shows is this when present.
    #[serde(default)]
    pub country_pin: String,
    /// RIR delegated registration country (two uppercase letters, or empty when
    /// unknown). Public like `country`: never reveals the IP address itself.
    #[serde(default)]
    pub ip_rir_country: String,
    /// Set in the panel; empty is ungrouped. Public, like the name.
    #[serde(default)]
    pub group: String,
    /// Set in the panel, in canonical form, for what neither agent nor hub can
    /// know: the home line behind a transparent proxy, or which of several public
    /// addresses to show. Each replaces the address shown for its family; empty
    /// is automatic. Panel only, like `ip`.
    #[serde(default)]
    pub ipv4_pin: String,
    #[serde(default)]
    pub ipv6_pin: String,
    /// Unix seconds of the node's last report, written once a minute alongside
    /// the metric row. Zero for a node that has never reported.
    #[serde(default)]
    pub last_seen: i64,
    /// Whether going offline and coming back are announced. See `notify`.
    #[serde(default)]
    pub notify: bool,
    #[serde(default)]
    pub down_since: i64,
    /// What the agent authenticates with. Readable so the panel can display an
    /// install command on demand; it never leaves the admin view.
    #[serde(default)]
    pub token: String,
    /// Planned maintenance window end (Unix seconds). Alerts are muted while
    /// `mute_until > now`.
    #[serde(default)]
    pub mute_until: i64,
    /// Comma-separated service/process/port watch targets pushed to the agent.
    #[serde(default)]
    pub watch_targets: String,
    /// Bitmask of optional background agent checks (`1` = route, `2` = unlock,
    /// `4` = ssh_audit, `8` = homelab).
    #[serde(default)]
    pub probe_extra: i64,
    /// Comma-separated DNSBL provider names that flagged this node's IPv4.
    #[serde(default, skip_deserializing)]
    pub rbl_hits: String,
    /// Unix timestamp of last RBL DNSBL check.
    #[serde(default, skip_deserializing)]
    pub rbl_checked_at: i64,
}

fn yes() -> bool {
    true
}

/// Omitted settings stay unchanged. An explicit null clears the expiry date.
/// The position in the list is not among them: it changes only through
/// `reorder_nodes`, which takes the whole order at once.
#[derive(Deserialize, Default)]
pub struct NodePatch {
    pub name: Option<String>,
    pub public: Option<bool>,
    pub price: Option<f64>,
    pub currency: Option<String>,
    pub billing_cycle: Option<String>,
    #[serde(default, deserialize_with = "expiry_patch")]
    pub expires_at: Option<Option<String>>,
    pub remark: Option<String>,
    pub public_remark: Option<String>,
    pub traffic_limit: Option<i64>,
    pub traffic_base: Option<u32>,
    pub traffic_mode: Option<String>,
    pub traffic_reset_day: Option<u32>,
    pub traffic_reset_time: Option<u32>,
    pub billing_timezone: Option<String>,
    pub notify: Option<bool>,
    pub country_pin: Option<String>,
    pub ipv4_pin: Option<String>,
    pub ipv6_pin: Option<String>,
    pub group: Option<String>,
    pub mute_until: Option<i64>,
    pub watch_targets: Option<String>,
    pub probe_extra: Option<i64>,
}

fn expiry_patch<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Deserialize, Default)]
pub struct TrafficPatch {
    pub total_rx: Option<i64>,
    pub total_tx: Option<i64>,
    pub month_rx: Option<i64>,
    pub month_tx: Option<i64>,
}
fn usd() -> String {
    "USD".into()
}
fn monthly() -> String {
    "monthly".into()
}
fn sum() -> String {
    "sum".into()
}
fn one() -> u32 {
    1
}
fn binary() -> u32 {
    1024
}

#[derive(Serialize, Debug, Clone, Default, PartialEq)]
pub struct Traffic {
    pub total_rx: i64,
    pub total_tx: i64,
    pub month_rx: i64,
    pub month_tx: i64,
    pub month_start: String,
    pub day_rx: i64,
    pub day_tx: i64,
    /// Unix seconds at which the next billing period starts, as of the reading
    /// just booked; zero where nothing computed it. See `agent_ws::file`.
    #[serde(skip)]
    pub next_reset: i64,
}

impl Traffic {
    /// This period's usage as the node's plan meters it. Summing both directions
    /// regardless would hold a plan billed on upload alone against the wrong
    /// figure. The traffic alert and `node_view` both read this, so the
    /// percentage an alert quotes matches the usage the pages show.
    pub fn month_used(&self, traffic_mode: &str) -> i64 {
        match traffic_mode {
            "up" => self.month_tx,
            "down" => self.month_rx,
            "max" => self.month_rx.max(self.month_tx),
            _ => self.month_rx.saturating_add(self.month_tx),
        }
    }
}

fn tcp_kind() -> String {
    "tcp".into()
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PingTask {
    #[serde(default)]
    pub id: i64,
    pub name: String,
    pub target: String,
    #[serde(default)]
    pub interval: i64,
    #[serde(default)]
    pub nodes: Vec<i64>,
    /// Nodes created later are assigned this probe as they are added. Existing
    /// nodes follow `nodes` alone.
    #[serde(default)]
    pub auto_join: bool,
    #[serde(default = "tcp_kind")]
    pub kind: String,
    #[serde(default)]
    pub expect_code: i64,
    #[serde(default)]
    pub expect_keyword: String,
    #[serde(default, skip_deserializing)]
    pub last_cert_days: Option<i64>,
    #[serde(default, skip_deserializing)]
    pub last_status: Option<i64>,
    #[serde(default, skip_deserializing)]
    pub last_jitter: Option<i64>,
    #[serde(default)]
    pub card_pin: bool,
    #[serde(default)]
    pub chain: String,
    /// The assignments the editor started from. When given on an update, only
    /// the difference between it and `nodes` is applied, so an assignment made
    /// while the editor was open -- a node joining through `auto_join` -- is
    /// not removed by a list that predates it.
    #[serde(default, skip_serializing)]
    pub base: Option<Vec<i64>>,
}

impl Default for PingTask {
    fn default() -> Self {
        Self {
            id: 0,
            name: String::new(),
            target: String::new(),
            interval: 0,
            nodes: Vec::new(),
            auto_join: false,
            kind: tcp_kind(),
            expect_code: 0,
            expect_keyword: String::new(),
            last_cert_days: None,
            last_status: None,
            last_jitter: None,
            card_pin: false,
            chain: String::new(),
            base: None,
        }
    }
}

/// Stored row in `notify_channel` (includes plaintext `secret` for delivery).
#[derive(Debug, Clone)]
pub struct NotifyChannelRow {
    pub id: i64,
    pub name: String,
    pub kind: String,
    pub target: String,
    pub secret: String,
    pub groups: String,
    pub events: String,
    pub enabled: bool,
    pub created_at: i64,
}

/// Write payload for creating or updating a `notify_channel` row.
#[derive(Debug, Clone, Default)]
pub struct NotifyChannelInput {
    pub name: String,
    pub kind: String,
    pub target: String,
    pub secret: String,
    pub clear_secret: bool,
    pub groups: String,
    pub events: String,
    pub enabled: bool,
}

/// Public-safe summary of a registered WebAuthn passkey.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct PasskeyInfo {
    pub id: i64,
    pub name: String,
    pub created_at: i64,
    pub last_used: i64,
}

/// Full stored passkey row used during WebAuthn assertion verification.
#[derive(Debug, Clone)]
pub struct PasskeyRecord {
    pub id: i64,
    pub name: String,
    pub alg: i64,
    pub public_key: Vec<u8>,
    pub sign_count: i64,
}

/// One row of the `alert_log` ring buffer.
#[derive(Serialize, Debug, Clone)]
pub struct AlertLogRow {
    pub id: i64,
    pub created_at: i64,
    pub event: String,
    pub node_name: String,
    pub channel_id: i64,
    pub channel_name: String,
    pub channel_kind: String,
    pub title: String,
    pub message: String,
    pub status: String,
    pub http_code: i64,
    pub error_msg: String,
}

/// Input for recording one notification delivery outcome in `alert_log`.
pub struct AlertLogInput<'a> {
    pub event: &'a str,
    pub node_name: &'a str,
    pub channel_id: i64,
    pub channel_name: &'a str,
    pub channel_kind: &'a str,
    pub title: &'a str,
    pub message: &'a str,
    pub status: &'a str,
    pub http_code: i64,
    pub error_msg: &'a str,
}

/// Stored row in `status_page`.
#[derive(Serialize, Debug, Clone)]
pub struct StatusPageRow {
    pub id: i64,
    pub slug: String,
    pub title: String,
    pub subtitle: String,
    pub logo_url: String,
    pub groups: String,
    pub node_ids: Vec<i64>,
    pub show_hardware: bool,
    pub show_matrix: bool,
    pub custom_domain: String,
    pub created_at: i64,
}

/// Write payload for creating or updating a `status_page` row.
#[derive(Debug, Clone, Default)]
pub struct StatusPageInput {
    pub slug: String,
    pub title: String,
    pub subtitle: String,
    pub logo_url: String,
    pub groups: String,
    pub node_ids: Vec<i64>,
    pub show_hardware: bool,
    pub show_matrix: bool,
    pub custom_domain: String,
}

/// Stored row in `incident` (strict alphabetical field order for deterministic JSON).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct IncidentRow {
    pub body: String,
    pub created_at: i64,
    pub id: i64,
    pub message: String,
    pub node_ids: Vec<i64>,
    pub page_slug: String,
    pub resolved_at: Option<i64>,
    pub severity: String,
    pub status: String,
    pub title: String,
    pub updated_at: i64,
}

/// Write payload for creating or updating an `incident` row.
#[derive(Debug, Clone, Default)]
pub struct IncidentInput {
    pub title: String,
    pub body: String,
    pub severity: String,
    pub status: String,
    pub page_slug: String,
    pub node_ids: Vec<i64>,
}

/// Public-safe summary of a scoped API key (`key_hash` is never serialized).
#[derive(Serialize, Debug, Clone)]
pub struct ApiKeyInfo {
    pub id: i64,
    pub name: String,
    pub prefix: String,
    pub scopes: String,
    pub created_at: i64,
    pub last_used_at: i64,
}

/// Returned once when a new scoped API key is created.
#[derive(Serialize, Debug, Clone)]
pub struct CreatedApiKey {
    pub id: i64,
    pub name: String,
    pub prefix: String,
    pub scopes: String,
    pub key: String,
}

/// Cached metadata of an active panel session (`admin`, `operator`, or `viewer`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionMeta {
    pub expires_at: i64,
    pub user_id: i64,
    pub username: String,
    pub role: String,
    pub allowed_groups: String,
}

/// Public-safe summary of a sub-account in `panel_user`.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct PanelUserRow {
    pub id: i64,
    pub username: String,
    pub role: String,
    pub allowed_groups: String,
    pub created_at: i64,
    pub last_login_at: i64,
}

/// Full stored sub-account row used during Argon2 login verification.
#[derive(Debug, Clone)]
pub struct PanelUserRecord {
    pub id: i64,
    pub username: String,
    pub password_hash: String,
    pub role: String,
    pub allowed_groups: String,
}

/// Write payload for updating a `panel_user` row.
#[derive(Debug, Clone, Default)]
pub struct PanelUserInput {
    pub username: String,
    pub password_hash: Option<String>,
    pub role: String,
    pub allowed_groups: String,
}

/// Stored row in `domain_watch` (B6 RDAP / TLS chain / DNS anti-hijack).
#[derive(Serialize, Debug, Clone)]
pub struct DomainWatchRow {
    pub id: i64,
    pub name: String,
    pub domain: String,
    pub port: u16,
    pub expect_dns: String,
    pub interval_secs: i64,
    pub domain_days: Option<i64>,
    pub cert_days: Option<i64>,
    pub chain_ok: Option<bool>,
    pub dns_ok: Option<bool>,
    pub resolved_ips: String,
    pub last_error: String,
    pub last_check_at: i64,
    pub alert_days: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct DomainWatchInput {
    pub name: String,
    pub domain: String,
    pub port: u16,
    pub expect_dns: String,
    pub interval_secs: i64,
    pub alert_days: i64,
}

#[derive(Debug, Clone, Default)]
pub struct DomainWatchCheckResult {
    pub domain_days: Option<i64>,
    pub cert_days: Option<i64>,
    pub chain_ok: bool,
    pub dns_ok: bool,
    pub resolved_ips: String,
    pub last_error: String,
    pub checked_at: i64,
}

/// Stored row in `push_monitor` (B7 passive heartbeat / cron watchdog).
#[derive(Serialize, Debug, Clone)]
pub struct PushMonitorRow {
    pub id: i64,
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub token: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub push_url: String,
    pub group_name: String,
    pub interval_secs: i64,
    pub grace_secs: i64,
    pub last_push_at: i64,
    pub last_status: String,
    pub last_ping_ms: Option<i64>,
    pub last_msg: String,
    pub down_since: i64,
    pub notify: bool,
    pub created_at: i64,
    pub public: bool,
    pub node_id: Option<i64>,
    pub chain: String,
    pub fail_streak: i64,
    pub alert_after: i64,
}

#[derive(Debug, Clone)]
pub struct PushMonitorInput {
    pub name: String,
    pub group_name: String,
    pub interval_secs: i64,
    pub grace_secs: i64,
    pub notify: bool,
    pub public: bool,
    pub node_id: Option<i64>,
    pub chain: String,
    pub alert_after: i64,
}

impl Default for PushMonitorInput {
    fn default() -> Self {
        Self {
            name: String::new(),
            group_name: String::new(),
            interval_secs: 300,
            grace_secs: 60,
            notify: true,
            public: false,
            node_id: None,
            chain: String::new(),
            alert_after: 3,
        }
    }
}

/// Stored row in `status_subscriber` (C10 visitor incident webhook subscriptions).
#[derive(Serialize, Debug, Clone)]
pub struct StatusSubscriberRow {
    pub id: i64,
    pub page_slug: String,
    pub kind: String,
    #[serde(skip_serializing)]
    pub target: String,
    pub target_mask: String,
    pub created_at: i64,
}

/// Stored row in `ddns_rule` (C11 native DDNS bindings).
#[derive(Serialize, Debug, Clone)]
pub struct DdnsRuleRow {
    pub id: i64,
    pub node_id: i64,
    pub provider: String,
    pub zone_id: String,
    pub record_name: String,
    #[serde(skip_serializing)]
    pub token: String,
    pub token_set: bool,
    pub ip_mode: String,
    pub last_ip: String,
    pub last_sync_at: i64,
    pub last_error: String,
    pub enabled: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct DdnsRuleInput {
    pub node_id: i64,
    pub provider: String,
    pub zone_id: String,
    pub record_name: String,
    pub token: String,
    pub ip_mode: String,
    pub enabled: bool,
}

/// Stored row in `webpush_sub` (D13 VAPID Web Push subscriptions).
#[derive(Serialize, Debug, Clone)]
pub struct WebPushSubRow {
    pub id: i64,
    pub scope: String,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub created_at: i64,
}

/// Recent probe health summary per node for 3-state network blockage diagnosis.
#[derive(Debug, Clone, Copy, Default)]
pub struct ProbeDiagSummary {
    pub icmp_ok: u32,
    pub tcp_http_total: u32,
    pub tcp_http_dead: u32,
    pub total: u32,
    pub dead: u32,
}

/// Points SQLite's temporary files -- the copy `VACUUM` rebuilds the database
/// into, and any sort too large for memory -- at the directory holding the
/// database. Every deployment keeps that directory writable and sized for the
/// database (the unit's `ReadWritePaths`, the image's /data), and the backup and
/// restore scratch files already go there.
///
/// SQLite otherwise tries $SQLITE_TMPDIR, $TMPDIR, /var/tmp, /usr/tmp, /tmp and
/// the working directory. The Docker image is built from scratch and has none of
/// them writable. The rebuilt copy stays in a page cache sized like the main
/// database's 8 MiB and needs a file only beyond it, so `VACUUM` would succeed
/// on a database compacting to 6.3 MB and fail on one compacting to 9 MB, with
/// "unable to determine a suitable directory for temporary files". SQLite
/// unlinks each file as it opens it, so none remain there.
///
/// Process-wide and not thread-safe, so it is called once, before any
/// connection is opened. A bare file name keeps SQLite's own search, which ends
/// at the working directory holding it.
pub fn temp_files_beside(database: &str) -> Result<()> {
    let Some(dir) = std::path::Path::new(database).parent().filter(|d| !d.as_os_str().is_empty()) else {
        return Ok(());
    };
    let dir = dir.to_string_lossy().replace('\'', "''");
    Connection::open_in_memory()?.execute_batch(&format!("PRAGMA temp_store_directory = '{dir}'"))?;
    Ok(())
}

/// Restricts the database to its owner.
///
/// It is the credential store: node tokens in the clear, the GitHub client
/// secret, the password hash. SQLite creates it under the umask, which at a
/// default 022 is world-readable, and the WAL and shm files hold the same rows.
///
/// Best effort: a filesystem without Unix modes still works.
fn restrict(path: &str) {
    for file in [path.to_owned(), format!("{path}-wal"), format!("{path}-shm")] {
        own_only(&file);
    }
}

/// One file, owner-only.
fn own_only(file: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
}

/// Opens a read-only connection to the database: [`Db`]'s reader, and the one
/// [`Db::backup_into`] exports through. Read-only from the open, so no statement
/// reaching it can write. It inherits none of the PRAGMAs in `SCHEMA`, so the
/// busy timeout is set again; without it, a checkpoint racing a read would
/// return SQLITE_BUSY immediately.
fn read_only(file: &str) -> Result<Connection> {
    let conn = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute_batch(
        "PRAGMA temp_store = MEMORY;
         PRAGMA mmap_size = 67108864;
         PRAGMA cache_size = -4096;",
    )?;
    Ok(conn)
}

struct LoadedCaches {
    settings: HashMap<String, String>,
    has_passkeys: bool,
}

fn load_caches(conn: &Connection, keyring: &Keyring) -> Result<LoadedCaches> {
    let settings = conn
        .prepare("SELECT key, value FROM setting")?
        .query_map([], |r| {
            let key: String = r.get(0)?;
            let stored: String = r.get(1)?;
            let val = if is_encrypted_setting(&key) { keyring.open(&stored) } else { stored };
            Ok((key, val))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let has_passkeys: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM passkey)", [], |r| r.get(0))?;
    Ok(LoadedCaches { settings, has_passkeys })
}

/// The `main` database's path as SQLite reports it, empty for `:memory:`.
/// Queried rather than cached so there is a single answer to which file is
/// open.
fn main_file(conn: &Connection) -> String {
    conn.query_row("PRAGMA database_list", [], |r| r.get(2)).unwrap_or_default()
}

fn bytes_of(file: &str) -> i64 {
    std::fs::metadata(file).map(|m| m.len() as i64).unwrap_or(0)
}

/// Bytes the database occupies. The WAL is included: committed rows remain there
/// until a checkpoint folds them into the main file, so the two together are what
/// an operator sees on disk.
fn on_disk(file: &str) -> i64 {
    bytes_of(file) + bytes_of(&format!("{file}-wal"))
}

/// The rows behind the latency chart: one node's probe results over a window,
/// bucketed and in time order. Everything the chart draws is folded out of them
/// in [`close_bucket`].
///
/// The key is `(node_id, ts, task_id)`, so this is a seek and the rows emerge
/// sorted without a sorter, which is what allows the fold to hold one bucket at
/// a time. Asking SQLite for the summary instead cost three sorts of the whole
/// window -- two window passes and a GROUP BY -- against this single scan: on a
/// week of four probes, 284 ms against 54 ms, all of it holding the connection
/// the agents write through.
///
/// A constant because the query plan is asserted against it in
/// `rekeying_ping_record_keeps_the_rows_and_lets_the_chart_query_seek`.
const PING_ROWS: &str = "SELECT ts/?3, task_id, latency FROM ping_record
     WHERE node_id=?1 AND ts>=?2
           AND task_id IN (SELECT task_id FROM ping_node WHERE node_id=?1)
     ORDER BY ts";

/// [`PING_ROWS`] for the hourly tier: the folded hours before the watermark
/// `?4`, in time order off the key.
const PING_HOURS: &str = "SELECT ts/?3, task_id, answered, lost, latency, lo, hi FROM ping_hour
     WHERE node_id=?1 AND ts>=?2 AND ts<?4
           AND task_id IN (SELECT task_id FROM ping_node WHERE node_id=?1)
     ORDER BY ts";

/// Minute rows are kept this many days at most, and windows up to this wide are
/// drawn from them. It is the widest window where they change what is drawn: at
/// the 1,440-point budget a week is 7-minute points, where hourly rows would
/// give 168. A month is half-hour points from minute rows and hourly from the
/// tier, which a chart the width of a screen cannot tell apart.
pub const DETAIL_DAYS: i64 = 7;

/// The longest history a hub keeps. A year spans the longest billing cycle the
/// panel records, so a machine paid annually can be judged over a whole term.
/// At 100 nodes with four probes the hourly tier holds about 145 MiB for it,
/// where minute rows would hold 6.6 GiB.
pub const MAX_RETENTION_DAYS: i64 = 365;

/// History kept where the panel has never saved a value: a month. Its hourly
/// tier adds about 0.12 MiB per node with four probes to the week of minute rows
/// every setting keeps.
const DEFAULT_RETENTION_DAYS: i64 = 30;

/// How long after an hour ends its rows may still arrive. Metric rows are
/// written as they are stamped, but probe results wait in the session until a
/// frame from a later minute arrives, and an agent may send one as seldom as
/// once an hour: its `--interval` and a probe's interval are both capped at
/// 3600 seconds.
const LATE: i64 = 3_600 + 60;

/// Setting holding the start of the first hour not yet folded into the hourly
/// tier. Internal: the settings routes neither return nor accept it.
pub(crate) const ROLLED: &str = "history_rolled";

/// One chart window as the database answers it.
#[derive(Clone, Copy, Debug)]
pub struct Span {
    /// Start of the window, in unix seconds.
    pub since: i64,
    /// Seconds each returned point covers: whole minutes, or whole hours when
    /// `hourly`, so that no hourly row straddles two points.
    pub step: i64,
    /// Whether the window reaches past [`DETAIL_DAYS`] and is read from the
    /// hourly tier.
    pub hourly: bool,
}

#[cfg(test)]
impl Span {
    /// A window read from minute rows alone.
    pub fn minutes(since: i64, step: i64) -> Self {
        Span { since, step, hourly: false }
    }
}

/// Lets a caller waiting on the connection take it between the steps of a long
/// maintenance run. Dropping the guard alone does not: `std::sync::Mutex` is
/// not fair, and the thread releasing it takes it back before a woken waiter
/// runs. Without the pause, on the upgrade of 90 days of 100 nodes, a request
/// would wait up to 12 s behind a prune releasing the lock between nodes.
fn let_waiters_in() {
    std::thread::sleep(std::time::Duration::from_millis(1));
}

/// Set once the hub begins to stop, and checked between the steps of
/// `roll_up` and `prune`. The runtime waits on blocking work before the process
/// exits, so the catch-up after an upgrade, minutes long, would otherwise hold
/// the exit past systemd's 90-second stop timeout and end in SIGKILL. Each step
/// commits on its own, and the next pass resumes where this one stopped.
static HALTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn halt() {
    HALTED.store(true, std::sync::atomic::Ordering::Relaxed);
}

fn halted() -> bool {
    HALTED.load(std::sync::atomic::Ordering::Relaxed)
}

/// The first hour not yet folded into the hourly tier, `None` before the first
/// rollup, while every row is still a minute row.
fn checked_metric_chunk(hour: i64, count: i64, blob: &[u8]) -> Result<Vec<crate::tsdb::MetricSample>> {
    let rows = crate::tsdb::decode_chunk(blob)?;
    anyhow::ensure!(count > 0 && rows.len() as i64 == count, "invalid metric chunk row count");
    anyhow::ensure!(
        rows.iter().all(|row| row.ts >= hour && row.ts < hour.saturating_add(3600))
            && rows.windows(2).all(|pair| pair[0].ts < pair[1].ts),
        "invalid metric chunk timestamp range"
    );
    Ok(rows)
}

fn rolled(conn: &Connection) -> Result<Option<i64>> {
    let value: Option<String> =
        conn.query_row("SELECT value FROM setting WHERE key=?1", [ROLLED], |r| r.get(0)).optional()?;
    Ok(value.and_then(|v| v.parse().ok()))
}

/// The earliest `ts` across `tables`; see [`edge`].
fn oldest(conn: &Connection, tables: &[&str]) -> Result<Option<i64>> {
    edge(conn, tables, false, i64::MIN)
}

/// The latest `ts` across `tables`; see [`edge`].
fn newest(conn: &Connection, tables: &[&str]) -> Result<Option<i64>> {
    edge(conn, tables, true, i64::MIN)
}

/// The earliest, or with `latest` the latest, `ts` at or after `from` across
/// `tables`, sought node by node: every key here begins with `node_id`, and
/// `MIN(ts)` over a whole table scans it, 15.9 s at 90 days of 100 nodes
/// against 1.8 ms this way. `tables` are names from [`TABLES`].
fn edge(conn: &Connection, tables: &[&str], latest: bool, from: i64) -> Result<Option<i64>> {
    let aggregate = if latest { "MAX" } else { "MIN" };
    let per_node: Vec<String> = tables
        .iter()
        .map(|t| {
            format!(
                "SELECT (SELECT {aggregate}(ts) FROM {t} WHERE node_id=n.id AND ts>=?1) AS ts FROM node n"
            )
        })
        .collect();
    let sql = format!("SELECT {aggregate}(ts) FROM ({})", per_node.join(" UNION ALL "));
    Ok(conn.query_row(&sql, [from], |r| r.get(0))?)
}

/// Probe results as the latency fold receives them. A stored result is a
/// single answer or a single loss; an hourly row is that hour's answers,
/// represented by their median, and its losses.
struct Sample {
    answered: i64,
    lost: i64,
    median: Option<i64>,
    lo: Option<i64>,
    hi: Option<i64>,
}

impl Sample {
    /// One stored result. A timeout is stored as -1: counted as lost, and kept
    /// out of the median.
    fn result(latency: i64) -> Self {
        let answer = (latency >= 0).then_some(latency);
        Sample {
            answered: i64::from(answer.is_some()),
            lost: i64::from(answer.is_none()),
            median: answer,
            lo: answer,
            hi: answer,
        }
    }
}

/// One probe's samples within one bucket.
#[derive(Default)]
struct Tally {
    /// Each sample's median and the answers it stands for.
    medians: Vec<(i64, i64)>,
    lost: i64,
    lo: Option<i64>,
    hi: Option<i64>,
}

impl Tally {
    fn add(&mut self, s: Sample) {
        if let Some(median) = s.median {
            self.medians.push((median, s.answered));
        }
        self.lost += s.lost;
        self.lo = self.lo.into_iter().chain(s.lo).min();
        self.hi = self.hi.into_iter().chain(s.hi).max();
    }

    fn answered(&self) -> i64 {
        self.medians.iter().map(|m| m.1).sum()
    }

    /// The median of the answers, each sample's median counted once per answer
    /// it stands for. Over single results that is the ordinary median, the
    /// middle two averaged. Over hourly rows it is exact while a bucket is one
    /// hour and an approximation once it spans several, since the hours'
    /// medians stand in for the answers themselves.
    fn median(&mut self) -> Option<i64> {
        self.medians.sort_unstable();
        let total = self.answered();
        let at = |rank: i64| {
            let mut seen = 0;
            self.medians.iter().find(|m| {
                seen += m.1;
                seen >= rank
            })
        };
        // The 1-based ranks of the middle answer, or of the middle two.
        Some((at((total + 1) / 2)?.0 + at(total / 2 + 1)?.0) / 2)
    }
}

/// The longest the reports' writes wait for their commit; see `Db::batched`.
pub const BATCH: std::time::Duration = std::time::Duration::from_secs(1);

/// The writer, holding the reports' open batch; see [`Db::batched`].
struct Batch<'a> {
    conn: MutexGuard<'a, Connection>,
    lost: &'a AtomicBool,
    rollback_gen: &'a AtomicU64,
}

impl std::ops::Deref for Batch<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        &self.conn
    }
}

/// A statement that fails on a full disk or an I/O error can take the whole
/// batch with it, including bookings that already returned. Nothing else ends
/// the batch while this is held, so a connection back in autocommit means it
/// was rolled back.
impl Drop for Batch<'_> {
    fn drop(&mut self) {
        if self.conn.is_autocommit() {
            self.lost.store(true, Ordering::SeqCst);
            self.rollback_gen.fetch_add(1, Ordering::SeqCst);
        }
    }
}

/// Locks `mutex`, and when it is taken, waits with this thread's share of the
/// runtime handed to another.
///
/// A vacuum or a restore holds the writer for as long as the disk takes to
/// rewrite the file: minutes, on a slow one. Requests, browser streams, agent
/// handshakes and the hourly housekeeping reach it from async tasks, and each
/// waiting in place would take a worker thread with it: on one core with a
/// browser stream open, a 13 s vacuum would hold every other request for 12.5 s.
///
/// ponytail: each waiter holds a blocking thread -- during a vacuum or a
/// restore, every open browser stream and connected agent, plus each request
/// arriving meanwhile. Past tokio's default of 512 the next waiter stalls a
/// worker again; refuse waiters past a limit, as the history charts do, if
/// hubs reach that.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(e)) => e.into_inner(),
        Err(TryLockError::WouldBlock) => {
            let wait = || mutex.lock().unwrap_or_else(|e| e.into_inner());
            // `block_in_place` panics on a current-thread runtime, which is
            // what `#[tokio::test]` runs. Off the runtime's workers -- in
            // `spawn_blocking`, or already in `block_in_place` -- it calls the
            // closure as it is.
            match tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor()) {
                Ok(RuntimeFlavor::MultiThread) => tokio::task::block_in_place(wait),
                _ => wait(),
            }
        }
    }
}

/// Closing a connection rolls back its open transaction: the batch is committed
/// first.
impl Drop for Db {
    fn drop(&mut self) {
        self.commit_batch();
    }
}

impl Db {
    pub fn open(path: &str) -> Result<Self> {
        let conn = Connection::open(path)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        anyhow::ensure!(version <= SCHEMA_VERSION, "数据库版本 {version} 高于此 Hub 支持的 {SCHEMA_VERSION}");
        let keyring = Keyring::load_or_create(path, || {
            visit_encrypted_credentials(&conn, |_, _| {
                anyhow::bail!("数据库已有加密凭据，请提供原数据库 .key 或 MONITOR_SECRET_KEY");
            })
        })?;
        check_encrypted_credentials(&conn, &keyring)?;
        // Queried before CREATE TABLE runs: a file with no tables receives the
        // current schema directly rather than the history of how it was reached.
        let fresh = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table'", [], |r| r.get::<_, i64>(0))?
            == 0;
        conn.execute_batch(SCHEMA)?;
        restrict(path);

        migrate(&conn, if fresh { SCHEMA_VERSION } else { version }, &keyring)?;
        // A file from a release that kept no high marks gets them now, from its
        // rows. Otherwise deleting the newest node or probe before the next one
        // is created would lose its id, and `next_id` would issue it again.
        for table in ID_TABLES {
            put_setting(&conn, &format!("{table}_id_issued"), &issued(&conn, table)?.to_string())?;
        }
        let file = main_file(&conn);
        let (readers, wal_path) = if file.is_empty() {
            (Vec::new(), String::new())
        } else {
            let pool = (0..READER_POOL)
                .map(|_| read_only(&file).map(Mutex::new))
                .collect::<Result<Vec<_>>>()?;
            (pool, format!("{file}-wal"))
        };
        let auth_reader = if file.is_empty() { None } else { Some(Mutex::new(read_only(&file)?)) };
        let caches = load_caches(&conn, &keyring)?;
        Ok(Self {
            readers,
            auth_reader,
            next_reader: AtomicUsize::new(0),
            wal_path,
            conn: Mutex::new(conn),
            keyring,
            settings: RwLock::new(caches.settings),
            has_passkeys: AtomicBool::new(caches.has_passkeys),
            lost: AtomicBool::new(false),
            rollback_gen: AtomicU64::new(0),
            failing: Recurring::new("committing the reports' writes"),
        })
    }

    fn auth_reader(&self) -> MutexGuard<'_, Connection> {
        match &self.auth_reader {
            Some(reader) => lock(reader),
            None => self.conn(),
        }
    }

    fn reload_caches(&self, conn: &Connection) -> Result<()> {
        let caches = load_caches(conn, &self.keyring)?;
        *self.settings.write().unwrap_or_else(|e| e.into_inner()) = caches.settings;
        self.has_passkeys.store(caches.has_passkeys, Ordering::Relaxed);
        Ok(())
    }

    /// The writer, with the reports' batch committed first: a transaction of
    /// its own cannot begin inside the batch, and what it reads or replaces -- a
    /// restore, a vacuum, an export -- must include it.
    fn conn(&self) -> MutexGuard<'_, Connection> {
        let conn = lock(&self.conn);
        self.settle(&conn);
        conn
    }

    /// The writer for what agents' reports write: the traffic booking, the
    /// minute's history row, `last_seen` and probe results. These join one open
    /// transaction, committed by [`Db::commit_batch`] every [`BATCH`] or by the
    /// next use of [`Db::conn`], rather than each committing on its own.
    ///
    /// Every node writes three rows a minute, each a commit that appends whole
    /// pages to the WAL: at 300 nodes reporting each second, 15 commits a second
    /// writing 76.6 KiB/s to disk, against 5.2 KiB/s batched. A hub stopped
    /// without warning loses the open batch, up to one [`BATCH`] of writes, on
    /// top of the minute a held reading already risks (`agent_ws::file`); the
    /// traffic totals stay as they were, since an uncommitted booking leaves the
    /// baseline the next one subtracts from. A batch rolled back while the hub
    /// runs is reported by [`Db::batch_lost`], so the held readings it booked
    /// are booked again.
    ///
    /// Begun IMMEDIATE, taking the write lock at once. A deferred batch whose
    /// first statement reads holds only that snapshot, and a write from another
    /// process meanwhile -- `--reset-password` against a running hub -- would
    /// fail every write in the batch until its commit.
    fn batched(&self) -> Result<Batch<'_>> {
        let conn = lock(&self.conn);
        // Also true after a batch was rolled back: the next write opens a new one.
        if conn.is_autocommit() {
            conn.execute_batch("BEGIN IMMEDIATE")?;
        }
        Ok(Batch { conn, lost: &self.lost, rollback_gen: &self.rollback_gen })
    }

    /// The writer with the reports' batch left open, for reads on the reports'
    /// own path: through [`Db::conn`] they would commit it at their own rate.
    fn current(&self) -> MutexGuard<'_, Connection> {
        lock(&self.conn)
    }

    /// Commits the reports' open batch, if any; see [`Db::batched`].
    pub fn commit_batch(&self) {
        self.settle(&lock(&self.conn));
    }

    /// Commits the open batch, if any. One that fails to commit is rolled back
    /// rather than left open, where every later write would join a transaction
    /// that cannot commit.
    ///
    /// A full disk fails every batch until it is cleared, and is logged as a
    /// [`Recurring`] failure rather than once each [`BATCH`].
    fn settle(&self, conn: &Connection) {
        if conn.is_autocommit() {
            return;
        }
        match conn.execute_batch("COMMIT") {
            Ok(()) => {
                self.failing.succeeded();
            }
            Err(e) => {
                self.failing.failed(e.sqlite_error_code(), &e);
                let _ = conn.execute_batch("ROLLBACK");
                self.lost.store(true, Ordering::SeqCst);
                self.rollback_gen.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    /// Whether a batch was rolled back since the last call: the bookings in it
    /// returned, but none of them is stored.
    pub fn batch_lost(&self) -> bool {
        self.lost.swap(false, Ordering::SeqCst)
    }

    pub fn rollback_gen(&self) -> u64 {
        self.rollback_gen.load(Ordering::SeqCst)
    }

    /// A connection from the read-only pool (or the writer for `:memory:`).
    ///
    /// Uses `try_lock()` on `self.conn` so read-only queries never block behind
    /// a running `VACUUM` or `restore`. When the WAL grows past 4 MiB and the
    /// writer is free, all pool readers are briefly drained in fixed index order
    /// to prevent leapfrogging snapshots from pinning the WAL forever.
    fn reader(&self) -> MutexGuard<'_, Connection> {
        if self.readers.is_empty() {
            return self.conn();
        }
        if let Ok(conn) = self.conn.try_lock() {
            self.settle(&conn);
        }
        if !self.wal_path.is_empty() && bytes_of(&self.wal_path) > 4 << 20 && self.conn.try_lock().is_ok() {
            let mut guards: Vec<MutexGuard<'_, Connection>> = self.readers.iter().map(lock).collect();
            if let Ok(conn) = self.conn.try_lock() {
                self.settle(&conn);
                let _ = conn.busy_timeout(std::time::Duration::ZERO);
                let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
                let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
            }
            let keep = guards.swap_remove(0);
            drop(guards);
            return keep;
        }
        let len = self.readers.len();
        let start = self.next_reader.fetch_add(1, Ordering::Relaxed) % len;
        for offset in 0..len {
            let idx = (start + offset) % len;
            if let Ok(guard) = self.readers[idx].try_lock() {
                return guard;
            }
        }
        lock(&self.readers[start])
    }

    // ---- settings ----

    pub fn get(&self, key: &str) -> Option<String> {
        self.settings.read().unwrap_or_else(|e| e.into_inner()).get(key).cloned()
    }

    /// The zone the hub dates "today", the digest and its alerts in.
    pub fn hub_zone(&self) -> Zone {
        Zone::hub(self.get("timezone").as_deref())
    }

    /// Reads a setting from the in-memory cache without touching `self.conn()`.
    pub fn lookup(&self, key: &str) -> Result<Option<String>> {
        Ok(self.get(key))
    }

    pub fn set(&self, key: &str, value: &str) -> Result<()> {
        let mut conn = self.conn();
        let encrypted = is_encrypted_setting(key);
        let stored = if encrypted { self.keyring.seal(value)? } else { value.to_owned() };
        let provider = match key {
            "github_client_id" | "github_client_secret" | "github_redirect_uri" => Some("github"),
            "oidc_issuer" | "oidc_client_id" | "oidc_client_secret" | "oidc_admin_subjects"
            | "oidc_auth_url" | "oidc_token_url" | "oidc_userinfo_url" => Some("oidc"),
            _ => None,
        };
        if let Some(provider) = provider {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let prior = setting(&tx, key)?.map(|old| if encrypted { self.keyring.open(&old) } else { old });
            if prior.as_deref() != Some(value) {
                Self::rotate_sso_epoch(&tx, provider)?;
            }
            put_setting(&tx, key, &stored)?;
            tx.commit()?;
        } else {
            put_setting(&conn, key, &stored)?;
        }
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key.to_owned(), value.to_owned());
        Ok(())
    }

    pub(crate) fn record_backup_attempt(
        &self,
        finished_at: i64,
        status: &str,
        receipt: Option<&str>,
    ) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let time = finished_at.to_string();
        let mut values = vec![("backup_last_at", time.as_str()), ("backup_last_status", status)];
        if let Some(receipt) = receipt {
            values.extend([("backup_last_success_at", time.as_str()), ("backup_last_receipt", receipt)]);
        }
        for (key, value) in &values {
            put_setting(&tx, key, value)?;
        }
        tx.commit()?;
        self.settings.write().unwrap_or_else(|error| error.into_inner())
            .extend(values.into_iter().map(|(key, value)| (key.to_owned(), value.to_owned())));
        Ok(())
    }

    fn rotate_sso_epoch(conn: &Connection, provider: &str) -> Result<()> {
        put_setting(conn, &format!("{provider}_session_epoch"), &crate::auth::random_token())?;
        conn.execute("DELETE FROM session WHERE source = ?1", [provider])?;
        Ok(())
    }

    /// Stores the GitHub allow list and drops the bindings of the logins it no
    /// longer names, both or neither: a removal stored without its prune would
    /// leave the old account bound when the name is added back.
    pub fn set_github_allowed(&self, list: &str) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let ids = setting(&tx, crate::auth::GITHUB_IDS)?.unwrap_or_default();
        let kept = crate::auth::keep_listed(&ids, list);
        if setting(&tx, "github_allowed_users")?.as_deref() != Some(list) {
            Self::rotate_sso_epoch(&tx, "github")?;
        }
        put_setting(&tx, "github_allowed_users", list)?;
        put_setting(&tx, crate::auth::GITHUB_IDS, &kept)?;
        tx.commit()?;
        let mut cache = self.settings.write().unwrap_or_else(|e| e.into_inner());
        cache.insert("github_allowed_users".to_owned(), list.to_owned());
        cache.insert(crate::auth::GITHUB_IDS.to_owned(), kept);
        Ok(())
    }

    /// Resolves a configured GitHub subject from the authoritative settings.
    pub fn allowed_github_account(&self, login: &str, id: &str) -> Result<Option<String>> {
        let conn = self.auth_reader();
        // Read both settings in the same statement, including no-list states.
        let (list, bindings): (String, String) = conn.query_row(
            "SELECT
                COALESCE((SELECT value FROM setting WHERE key = 'github_allowed_users'), ''),
                COALESCE((SELECT value FROM setting WHERE key = 'github_user_ids'), '')",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let allowed = crate::auth::allowed_logins(&list);
        if let Ok(account) = id.parse::<u64>() {
            if allowed.iter().filter_map(|entry| crate::auth::github_id(entry)).any(|i| i == account) {
                return Ok(Some(id.to_owned()));
            }
        }
        Ok(allowed.iter().any(|name| name == login)
            .then(|| crate::auth::bound_id(&bindings, login).map(str::to_owned))
            .flatten())
    }

    // ---- nodes ----

    pub fn nodes(&self) -> Result<Vec<Node>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(&format!("SELECT {NODE_COLUMNS} FROM node ORDER BY sort, id"))?;
        let rows = stmt.query_map([], |r| Ok(row_to_node(r, &self.keyring)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn node(&self, id: i64) -> Result<Option<Node>> {
        Ok(self
            .conn()
            .prepare_cached(&format!("SELECT {NODE_COLUMNS} FROM node WHERE id = ?1"))?
            .query_row([id], |r| Ok(row_to_node(r, &self.keyring)))
            .optional()?)
    }

    /// Creates a node and returns its id.
    ///
    /// One transaction: `accumulate` reads the `traffic` row on every report, so
    /// a node lacking one cannot report. The node also takes every `auto_join`
    /// probe here, at most [`Self::MAX_PROBES_PER_NODE`] rows, a limit
    /// `save_ping_task` enforces.
    pub fn create_node(&self, n: &Node, token: &str) -> Result<i64> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let id = self.insert_node(&tx, n, token)?;
        tx.commit()?;
        self.cache_node_id(id);
        Ok(id)
    }

    pub(crate) fn insert_node(&self, tx: &rusqlite::Transaction, n: &Node, token: &str) -> Result<i64> {
        let sealed_token = self.keyring.seal(token)?;
        let token_hash = if token.is_empty() { String::new() } else { sha256_hex(token) };
        if !token_hash.is_empty() {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM node WHERE token_hash = ?1)",
                [&token_hash],
                |r| r.get(0),
            )?;
            if exists {
                anyhow::bail!("duplicate node token");
            }
        }
        let id = next_id(tx, "node")?;
        tx.execute(
            // A new node goes first, where the one who just added it looks. The
            // caller sends sort 0, which would tie with whatever the last reorder
            // placed first.
            "INSERT INTO node (id, name, token, sort, public, price, currency, billing_cycle,
                               expires_at, remark, traffic_limit, traffic_mode, traffic_reset_day, created_at,
                               group_name, traffic_reset_time, billing_timezone, traffic_base, mute_until,
                               token_hash, watch_targets, probe_extra)
             VALUES (?14,?1,?2,(SELECT COALESCE(MIN(sort),1)-1 FROM node),?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,
                     ?15,?16,?17,?18,?19,?20,?21)",
            params![
                n.name,
                sealed_token,
                n.public,
                n.price,
                n.currency,
                n.billing_cycle,
                n.expires_at,
                n.remark,
                n.traffic_limit,
                n.traffic_mode,
                n.traffic_reset_day,
                Utc::now().timestamp(),
                "",
                id,
                n.traffic_reset_time,
                n.billing_timezone,
                n.traffic_base,
                n.mute_until,
                token_hash,
                n.watch_targets,
                n.probe_extra
            ],
        )?;
        // Created in a group, it joins that group's rows as a node moved into it
        // later would, rather than drag the group's tab to the front.
        if !n.group.is_empty() {
            Self::gather_into_group(tx, &[id], &n.group)?;
            tx.execute("UPDATE node SET group_name=?1 WHERE id=?2", params![n.group, id])?;
        }
        // Only a registration without `--name` arrives unnamed; the panel
        // requires a name.
        if n.name.is_empty() {
            tx.execute("UPDATE node SET name = ?1 WHERE id = ?2", params![format!("节点 {id}"), id])?;
        }
        tx.execute("INSERT INTO traffic (node_id) VALUES (?1)", [id])?;
        tx.execute(
            "INSERT INTO ping_node (task_id, node_id) SELECT id, ?1 FROM ping_task WHERE auto_join",
            [id],
        )?;
        Ok(id)
    }

    fn cache_node_id(&self, id: i64) {
        self.settings.write().unwrap_or_else(|e| e.into_inner())
            .insert("node_id_issued".to_owned(), id.to_string());
    }

    pub fn set_registration_window(&self, key: &str, until: i64) -> Result<()> {
        let sealed = self.keyring.seal(key)?;
        let hash = if key.is_empty() { String::new() } else { sha256_hex(key) };
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        put_setting(&tx, "register_key", &sealed)?;
        put_setting(&tx, "register_key_hash", &hash)?;
        put_setting(&tx, "register_until", &until.to_string())?;
        put_setting(&tx, "register_used", "0")?;
        tx.commit()?;
        let mut settings = self.settings.write().unwrap_or_else(|e| e.into_inner());
        settings.insert("register_key".to_owned(), key.to_owned());
        settings.insert("register_until".to_owned(), until.to_string());
        Ok(())
    }

    pub fn register_node(&self, key: &str, node: &Node, token: &str) -> Result<Registration> {
        fn check(conn: &Connection, candidate_hash: &str) -> Result<Option<Registration>> {
            let until = setting(conn, "register_until")?.and_then(|v| v.parse().ok()).unwrap_or(0);
            if crate::api::left_of(until, Utc::now().timestamp()) == 0 {
                return Ok(Some(Registration::Closed));
            }
            let stored = setting(conn, "register_key_hash")?.unwrap_or_default();
            if stored.is_empty() {
                return Ok(Some(Registration::Closed));
            }
            if !crate::auth::constant_eq(stored.as_bytes(), candidate_hash.as_bytes()) {
                return Ok(Some(Registration::WrongKey));
            }
            Ok(None)
        }
        let hash = sha256_hex(key);
        // Invalid external requests do not acquire the writer. Repeat the
        // check under the successful write's transaction to catch rotation.
        if let Some(outcome) = check(&self.auth_reader(), &hash)? {
            return Ok(outcome);
        }
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let Some(outcome) = check(&tx, &hash)? {
            return Ok(outcome);
        }
        let used: i64 = setting(&tx, "register_used")?.and_then(|v| v.parse().ok()).unwrap_or(0);
        if used >= crate::api::REGISTER_LIMIT {
            return Ok(Registration::Full);
        }
        let id = self.insert_node(&tx, node, token)?;
        put_setting(&tx, "register_used", &(used + 1).to_string())?;
        tx.commit()?;
        self.cache_node_id(id);
        Ok(Registration::Created)
    }

    /// Records when the node last reported, with the capacities that report
    /// carried. Written with each metric row and once more as the session ends,
    /// so an offline node shows the disk it last had rather than the one it
    /// connected with. A capacity absent from `metrics` keeps its stored value.
    pub fn touch_seen(&self, id: i64, ts: i64, metrics: &serde_json::Value) -> Result<()> {
        let n = |k: &str| metrics.get(k).and_then(serde_json::Value::as_i64);
        self.batched()?
            .prepare_cached(
                "UPDATE node SET last_seen=?2, mem_total=COALESCE(?3,mem_total),
                                 swap_total=COALESCE(?4,swap_total), disk_total=COALESCE(?5,disk_total)
                 WHERE id=?1",
            )?
            .execute(params![id, ts, n("mem_total"), n("swap_total"), n("disk_total")])?;
        Ok(())
    }

    pub(crate) fn apply_configuration<T>(&self, apply: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let result = apply(&tx)?;
        let ids = ["node", "ping_task", "domain_watch", "push_monitor", "status_page"];
        let mut issued = Vec::new();
        for table in ids {
            let key = format!("{table}_id_issued");
            if let Some(value) = setting(&tx, &key)? {
                issued.push((key, value));
            }
        }
        {
            let mut stmt = tx.prepare("SELECT key, value FROM setting WHERE key GLOB 'theme_config:*'")?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
            for row in rows {
                issued.push(row?);
            }
        }
        tx.commit()?;
        self.settings.write().unwrap_or_else(|e| e.into_inner()).extend(issued);
        Ok(result)
    }

    /// False when no node has this id.
    pub fn update_node(&self, id: i64, n: &NodePatch) -> Result<bool> {
        self.update_nodes(&[id], n)
    }

    /// Applies one patch to every node in `ids` in a single transaction. False,
    /// with nothing written, when any of them no longer exists: a batch applied
    /// to part of what was selected would leave the panel to work out which part.
    pub fn update_nodes(&self, ids: &[i64], n: &NodePatch) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        if !Self::update_nodes_in(&tx, ids, n)? {
            return Ok(false);
        }
        tx.commit()?;
        Ok(true)
    }

    pub(crate) fn update_nodes_in(tx: &rusqlite::Transaction<'_>, ids: &[i64], n: &NodePatch) -> Result<bool> {
        if let Some(group) = n.group.as_deref().filter(|g| !g.is_empty()) {
            Self::gather_into_group(tx, ids, group)?;
        }
        {
            let mut update = tx.prepare(
                "UPDATE node SET name=COALESCE(?2,name), public=COALESCE(?3,public),
                                 price=COALESCE(?4,price), currency=COALESCE(?5,currency),
                                 billing_cycle=COALESCE(?6,billing_cycle),
                                 expires_at=CASE WHEN ?7 THEN ?8 ELSE expires_at END,
                                 remark=COALESCE(?9,remark), traffic_limit=COALESCE(?10,traffic_limit),
                                 traffic_mode=COALESCE(?11,traffic_mode),
                                 traffic_reset_day=COALESCE(?12,traffic_reset_day),
                                 notify=COALESCE(?13,notify), country_pin=COALESCE(?14,country_pin),
                                 ipv4_pin=COALESCE(?15,ipv4_pin), ipv6_pin=COALESCE(?16,ipv6_pin),
                                 group_name=COALESCE(?17,group_name),
                                 public_remark=COALESCE(?18,public_remark),
                                 traffic_reset_time=COALESCE(?19,traffic_reset_time),
                                 billing_timezone=COALESCE(?20,billing_timezone),
                                 traffic_base=COALESCE(?21,traffic_base),
                                 mute_until=COALESCE(?22,mute_until),
                                 watch_targets=COALESCE(?23,watch_targets),
                                 probe_extra=COALESCE(?24,probe_extra)
                 WHERE id=?1",
            )?;
            for id in ids {
                let found = update.execute(params![
                    id,
                    n.name,
                    n.public,
                    n.price,
                    n.currency,
                    n.billing_cycle,
                    n.expires_at.is_some(),
                    n.expires_at.as_ref().and_then(|v| v.as_deref()),
                    n.remark,
                    n.traffic_limit,
                    n.traffic_mode,
                    n.traffic_reset_day,
                    n.notify,
                    n.country_pin,
                    n.ipv4_pin,
                    n.ipv6_pin,
                    n.group,
                    n.public_remark,
                    n.traffic_reset_time,
                    n.billing_timezone,
                    n.traffic_base,
                    n.mute_until,
                    n.watch_targets,
                    n.probe_extra
                ])?;
                // Dropping the transaction uncommitted rolls back the nodes
                // already updated.
                if found == 0 {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    /// Moves nodes about to enter `group` behind its last member, or to the end of
    /// the list when it has none. Themes order groups by first appearance, so a
    /// node entering from elsewhere in the list would otherwise drag its group's
    /// tab along. A whole group taking a new name stays where it is.
    fn gather_into_group(tx: &rusqlite::Transaction, ids: &[i64], group: &str) -> Result<()> {
        let list = tx
            .prepare("SELECT id, group_name FROM node ORDER BY sort, id")?
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let (entering, mut rest): (Vec<_>, Vec<_>) =
            list.into_iter().partition(|(id, from)| ids.contains(id) && from != group);
        let Some((_, first)) = entering.first() else { return Ok(()) };
        let renamed = !first.is_empty()
            && entering.iter().all(|(_, from)| from == first)
            && !rest.iter().any(|(_, g)| g == first || g == group);
        if renamed {
            return Ok(());
        }
        let at = rest.iter().rposition(|(_, g)| g == group).map_or(rest.len(), |last| last + 1);
        rest.splice(at..at, entering);
        let mut update = tx.prepare("UPDATE node SET sort=?2 WHERE id=?1")?;
        for (sort, (id, _)) in rest.iter().enumerate() {
            update.execute(params![id, sort as i64])?;
        }
        Ok(())
    }

    pub fn set_expiry(&self, id: i64, date: &str) -> Result<()> {
        self.conn().execute("UPDATE node SET expires_at=?2 WHERE id=?1", params![id, date])?;
        Ok(())
    }

    pub fn set_down_since(&self, id: i64, ts: i64) -> Result<()> {
        self.conn().execute("UPDATE node SET down_since=?2 WHERE id=?1", params![id, ts])?;
        Ok(())
    }

    pub fn set_node_rbl(&self, id: i64, rbl_hits: &str, checked_at: i64) -> Result<bool> {
        let changed = self.conn().execute(
            "UPDATE node SET rbl_hits=?2, rbl_checked_at=?3 WHERE id=?1",
            params![id, rbl_hits, checked_at],
        )?;
        Ok(changed > 0)
    }

    pub fn keyring(&self) -> &Keyring {
        &self.keyring
    }

    pub fn reorder_nodes(&self, ids: &[i64]) -> Result<()> {
        self.reorder("node", ids)
    }

    pub fn reorder_ping_tasks(&self, ids: &[i64]) -> Result<()> {
        self.reorder("ping_task", ids)
    }

    /// Renumbers `sort` from a list that must name every row exactly once, so a
    /// tab that missed an insert or a delete cannot renumber around it.
    fn reorder(&self, table: &str, ids: &[i64]) -> Result<()> {
        let unique: HashSet<_> = ids.iter().collect();
        if unique.len() != ids.len() {
            refuse!("排序里有重复的条目");
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let count: i64 = tx.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
        if count as usize != ids.len() {
            refuse!("列表已在别处改动，刷新后再排序");
        }
        let sql = format!("UPDATE {table} SET sort=?2 WHERE id=?1");
        for (sort, id) in ids.iter().enumerate() {
            if tx.execute(&sql, params![id, sort as i64])? != 1 {
                refuse!("列表已在别处改动，刷新后再排序");
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// False when no node has this id.
    pub fn delete_node(&self, id: i64) -> Result<bool> {
        let conn = self.conn();
        // `ping_record` carries no foreign key -- it is WITHOUT ROWID and keyed
        // for the chart query -- so it is cleared explicitly; the other history
        // tables cascade.
        conn.execute("DELETE FROM ping_record WHERE node_id = ?1", [id])?;
        conn.execute("UPDATE push_monitor SET node_id = NULL WHERE node_id = ?1", [id])?;
        Ok(conn.execute("DELETE FROM node WHERE id = ?1", [id])? > 0)
    }

    /// Deletes a batch of nodes and their probe history, releasing the writer
    /// between nodes so concurrent agent reports do not stall on large histories.
    pub fn delete_nodes(&self, ids: &[i64]) -> Result<usize> {
        let mut deleted = 0;
        for &id in ids {
            if self.delete_node(id)? {
                deleted += 1;
            }
            if ids.len() > 1 {
                let_waiters_in();
            }
        }
        Ok(deleted)
    }

    /// Replaces a node's token, which immediately locks out the old one. False
    /// when no node has this id.
    pub fn reset_token(&self, id: i64, token: &str) -> Result<bool> {
        let sealed = self.keyring.seal(token)?;
        let token_hash = if token.is_empty() { String::new() } else { sha256_hex(token) };
        let conn = self.conn();
        if !token_hash.is_empty() {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM node WHERE token_hash = ?1 AND id <> ?2)",
                params![&token_hash, id],
                |r| r.get(0),
            )?;
            if exists {
                anyhow::bail!("duplicate node token");
            }
        }
        Ok(conn.execute(
            "UPDATE node SET token=?2, token_hash=?3 WHERE id=?1",
            params![id, sealed, token_hash],
        )? > 0)
    }

    pub fn node_by_token(&self, token: &str) -> Result<Option<i64>> {
        if token.is_empty() {
            return Ok(None);
        }
        let want = sha256_hex(token);
        let row: Option<(i64, String)> = self
            .conn()
            .prepare_cached("SELECT id, token_hash FROM node WHERE token_hash = ?1")?
            .query_row([&want], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        Ok(row
            .filter(|(_, stored)| crate::auth::constant_eq(stored.as_bytes(), want.as_bytes()))
            .map(|(id, _)| id))
    }

    /// Stores the facts an agent sends on connect and again whenever they change,
    /// and reports whether the node still requires a country lookup for `source`,
    /// the address `agent_ws::country_source` chose. An empty `source` has no
    /// country and is never owed one. Capacities are not among them, even where an agent still
    /// sends them: they change with every mount, and [`Db::touch_seen`] keeps
    /// them from the reports.
    ///
    /// A new source invalidates the previous country, so the two move together in
    /// one statement: `SET` reads the row as it was, so the comparison is against
    /// the stored address rather than the one being written. The pair replaced
    /// moves to `country_prev_ip` / `country_prev` if it had an answer, and a
    /// source equal to that address takes its answer back without a lookup.
    pub fn save_facts(&self, id: i64, f: &serde_json::Value, ip: &str, source: &str) -> Result<bool> {
        // Six of these -- os, kernel, arch, virt, cpu_name, agent_version -- go
        // straight into the anonymous public frame, which is rebuilt and pushed to
        // every viewer every two seconds, so without a ceiling one node would
        // determine that frame's size. 128 rather than 64: a real PRETTY_NAME runs
        // to about 60 characters and a CPU model to about 50.
        let s = |k: &str| reported_text(f.get(k).and_then(|v| v.as_str()).unwrap_or(""), 128);
        let n = |k: &str| f.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
        let conn = self.conn();
        conn.execute(
            "UPDATE node SET hostname=?2, os=?3, kernel=?4, arch=?5, virt=?6, cpu_name=?7,
                             cpu_cores=?8, agent_version=?9, ip=?10, ipv4=?11, ipv6=?12, country_ip=?13,
                             country=CASE WHEN country_ip=?13 THEN country
                                          WHEN country_prev_ip=?13 THEN country_prev ELSE '' END,
                             ip_rir_country=CASE WHEN country_ip=?13 THEN ip_rir_country ELSE '' END,
                             country_prev_ip=CASE WHEN country_ip=?13 OR country='' THEN country_prev_ip
                                                  ELSE country_ip END,
                             country_prev=CASE WHEN country_ip=?13 OR country='' THEN country_prev
                                               ELSE country END
             WHERE id=?1",
            params![
                id,
                s("hostname"),
                s("os"),
                s("kernel"),
                s("arch"),
                s("virt"),
                s("cpu_name"),
                n("cpu_cores"),
                s("agent_version"),
                ip,
                s("ipv4"),
                s("ipv6"),
                source
            ],
        )?;
        let blank: bool = conn.query_row("SELECT country = '' FROM node WHERE id=?1", [id], |r| r.get(0))?;
        Ok(blank && !source.is_empty())
    }

    /// Records where the hub saw a node over the address family its session is
    /// not in. Kept apart from `save_facts`, which an agent's hello rewrites: the
    /// two arrive on different connections, in no fixed order.
    pub fn set_ip_other(&self, id: i64, ip: &str) -> Result<()> {
        // Unchanged is not written: a reconnecting agent, or a token holder
        // repeating the request, would otherwise cost a write transaction each.
        self.conn().execute("UPDATE node SET ip_other=?2 WHERE id=?1 AND ip_other<>?2", params![id, ip])?;
        Ok(())
    }

    /// Whether the node still lacks a country for `source`: false once a lookup
    /// has landed, or once the node has moved to another address.
    pub fn country_owed(&self, id: i64, source: &str) -> Result<bool> {
        // Asked with every heartbeat of a node whose country no lookup has
        // answered, so cached, and on the batch rather than committing it.
        let owed = self
            .current()
            .prepare_cached("SELECT country = '' FROM node WHERE id=?1 AND country_ip=?2")?
            .query_row(params![id, source], |r| r.get(0))
            .optional()?;
        Ok(owed.unwrap_or(false))
    }

    /// Records the country a lookup returned, unless the node moved to another
    /// address while the lookup was outstanding. This is the same rule
    /// `save_facts` encodes in its `CASE`: the country belongs to the address it
    /// was asked about, so a late answer for an address the node has left is not
    /// an answer about the node. Kept apart from the panel's own writes:
    /// `update_node` never touches this column.
    pub fn set_country(&self, id: i64, cc: &str, source: &str) -> Result<()> {
        self.conn()
            .execute("UPDATE node SET country=?2 WHERE id=?1 AND country_ip=?3", params![id, cc, source])?;
        Ok(())
    }

    /// Records the RIR delegated registration country for `source`.
    pub fn set_ip_rir_country(&self, id: i64, cc: &str, source: &str) -> Result<()> {
        self.conn().execute(
            "UPDATE node SET ip_rir_country=?2 WHERE id=?1 AND (country_ip=?3 OR country_ip='')",
            params![id, cc, source],
        )?;
        Ok(())
    }

    /// Clears `ip_rir_country` for `id` (used when re-probing domestic CN nodes).
    pub fn clear_ip_rir_country(&self, id: i64) -> Result<()> {
        self.conn().execute("UPDATE node SET ip_rir_country='' WHERE id=?1", [id])?;
        Ok(())
    }

    /// Force-updates `ip_rir_country` and syncs `country_ip` for an explicit admin reprobe.
    pub fn force_set_ip_rir_country(&self, id: i64, cc: &str, source: &str) -> Result<bool> {
        let rows = self.conn().execute(
            "UPDATE node SET ip_rir_country=?2, country_ip=?3 WHERE id=?1",
            params![id, cc, source],
        )?;
        Ok(rows > 0)
    }

    // ---- traffic ----

    /// Every node's counters in one query, because the node list renders a row per
    /// node and a query per node would queue the agents' writes behind it.
    ///
    /// The period counters are gated on the period they were written for. They
    /// restart lazily in `accumulate`, on the node's next report, so a node
    /// offline since before a boundary still holds the previous period's bytes on
    /// disk. This is the only reader, so the rule lives in one place.
    pub fn all_traffic(&self) -> HashMap<i64, Traffic> {
        let hub = self.hub_zone();
        let conn = self.conn();
        let Ok(mut stmt) = conn.prepare_cached(
            "SELECT t.node_id, t.total_rx, t.total_tx, t.month_rx, t.month_tx, t.month_start,
                    t.day_rx, t.day_tx, t.day_start, n.traffic_reset_day, n.traffic_reset_time,
                    n.billing_timezone
                 FROM traffic t JOIN node n ON n.id = t.node_id",
        ) else {
            return HashMap::new();
        };
        let now = Utc::now();
        let day = hub.date(now).to_string();
        let rows = stmt.query_map([], |r| {
            // Zero rather than absent: a theme drawing a meter requires a
            // number.
            let current = |stored: String, now: &str, rx: i64, tx: i64| {
                if stored == now {
                    (rx, tx)
                } else {
                    (0, 0)
                }
            };
            let billing = Zone::billing(&r.get::<_, String>(11)?, &hub);
            let period = period_start(billing_date(now, r.get(10)?, &billing), r.get(9)?).to_string();
            let (month_rx, month_tx) = current(r.get(5)?, &period, r.get(3)?, r.get(4)?);
            let (day_rx, day_tx) = current(r.get(8)?, &day, r.get(6)?, r.get(7)?);
            Ok((
                r.get::<_, i64>(0)?,
                Traffic {
                    total_rx: r.get(1)?,
                    total_tx: r.get(2)?,
                    month_rx,
                    month_tx,
                    month_start: period,
                    day_rx,
                    day_tx,
                    next_reset: 0,
                },
            ))
        });
        rows.map(|r| r.flatten().collect()).unwrap_or_default()
    }

    /// Runs a statement on the writer, for tests that need the database to fail.
    #[cfg(test)]
    pub fn execute_for_test(&self, sql: &str) {
        let conn = self.conn();
        conn.execute_batch(sql).unwrap();
        let _ = self.reload_caches(&conn);
    }

    /// The traffic row as stored, without the period gate `all_traffic` applies,
    /// for tests that compare what two ways of booking left behind.
    #[cfg(test)]
    pub fn stored_traffic(&self, node_id: i64) -> Traffic {
        self.conn()
            .query_row(
                "SELECT total_rx, total_tx, month_rx, month_tx, month_start, day_rx, day_tx
                 FROM traffic WHERE node_id=?1",
                [node_id],
                |r| {
                    Ok(Traffic {
                        total_rx: r.get(0)?,
                        total_tx: r.get(1)?,
                        month_rx: r.get(2)?,
                        month_tx: r.get(3)?,
                        month_start: r.get(4)?,
                        day_rx: r.get(5)?,
                        day_tx: r.get(6)?,
                        next_reset: 0,
                    })
                },
            )
            .expect("a traffic row")
    }

    /// Books one reading of a node's raw kernel counters into its running totals.
    ///
    /// A changed boot_id, or a counter that moved backwards, means the reading no
    /// longer continues the previous one; the total must not follow it downward.
    /// Readings arrive here about once a minute rather than with every report,
    /// which gives the same totals: see `agent_ws::file`.
    ///
    /// `at` is when the hub received the reading, and dates it for the day and
    /// billing period. A reading held back over midnight is booked after it, and
    /// still belongs to the day it arrived in.
    ///
    /// The node's reset and billing zone, and the hub's zone, are read here
    /// rather than passed in: they are one join from a row this already reads,
    /// and fetching them separately would cost every booking a second
    /// acquisition of the single write connection.
    ///
    /// `booted` is when the machine started, by the hub's clock: the arrival
    /// less the reported uptime.
    pub fn accumulate(
        &self,
        node_id: i64,
        boot_id: &str,
        (rx, tx): (i64, i64),
        at: DateTime<impl TimeZone>,
        booted: Option<i64>,
    ) -> Result<Traffic> {
        let at = at.with_timezone(&Utc);
        let conn = self.batched()?;
        let row = conn
            .prepare_cached(
                "SELECT t.boot_id, t.last_rx, t.last_tx, t.total_rx, t.total_tx, t.month_rx, t.month_tx,
                    t.month_start, t.day_rx, t.day_tx, t.day_start, n.traffic_reset_day, n.last_seen,
                    n.traffic_reset_time, n.billing_timezone,
                    (SELECT value FROM setting WHERE key='timezone')
                 FROM traffic t JOIN node n ON n.id = t.node_id WHERE t.node_id=?1",
            )?
            .query_row([node_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, i64>(8)?,
                    r.get::<_, i64>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, u32>(11)?,
                    r.get::<_, i64>(12)?,
                    r.get::<_, u32>(13)?,
                    r.get::<_, String>(14)?,
                    r.get::<_, Option<String>>(15)?,
                ))
            })
            .optional()?;
        let (
            prev_boot,
            last_rx,
            last_tx,
            mut total_rx,
            mut total_tx,
            mut month_rx,
            mut month_tx,
            month_start,
            mut day_rx,
            mut day_tx,
            day_start,
            reset_day,
            last_seen,
            reset_time,
            billing,
            hub,
        ) = match row {
            Some(row) => row,
            None => {
                // Self-heal a missing `traffic` row for an existing node (e.g.,
                // after an interrupted restore or manual SQL edit) without ever
                // creating a row for a deleted or unknown `node_id`.
                let (reset_day, last_seen, reset_time, billing, hub) = conn
                    .prepare_cached(
                        "SELECT n.traffic_reset_day, n.last_seen, n.traffic_reset_time,
                            n.billing_timezone,
                            (SELECT value FROM setting WHERE key='timezone')
                         FROM node n WHERE n.id=?1",
                    )?
                    .query_row([node_id], |r| {
                        Ok((
                            r.get::<_, u32>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, u32>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?,
                        ))
                    })?;
                conn.prepare_cached("INSERT OR IGNORE INTO traffic (node_id) VALUES (?1)")?
                    .execute([node_id])?;
                warn!("node {node_id}: restored missing traffic row");
                (
                    String::new(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    String::new(),
                    0,
                    0,
                    String::new(),
                    reset_day,
                    last_seen,
                    reset_time,
                    billing,
                    hub,
                )
            }
        };
        let hub = Zone::hub(hub.as_deref());
        let billing = Zone::billing(&billing, &hub);

        // Only bytes this hub observed a counter climb through are booked.
        // Without a baseline under this exact boot there is nothing to subtract
        // from, and a bare reading represents the machine's entire history.
        //
        // The baseline can be missing in three ways, all handled identically. A
        // first reading has none. A reading that shrank under the same boot lost
        // one -- an interface included in the sum has disappeared -- so the
        // reading is the remainder of that history and booking it would count it
        // twice. A changed boot_id means the counters restarted, that the agent
        // now sums a different set of interfaces (it appends a digest of them,
        // so a device joining the sum is caught as well as one leaving it), or,
        // indistinguishably from the epoch alone, that a second machine shares
        // the token. Booking the reading would cost hundreds of gigabytes
        // against a total that only increases.
        //
        // Except for a machine that booted after the hub last heard from this
        // token: its counters started from zero while unobserved, so the reading
        // is exactly the bytes since boot -- a reboot during a hub outage would
        // otherwise lose the whole outage. A second machine sharing the token
        // booted before the other's last report, and an epoch whose kernel part
        // is unchanged is a different set of interfaces, not a restart. The
        // bytes between the last booking and the reboot remain lost.
        // `last_seen` trails the last report by up to a minute, so a machine
        // booted within it books its own bytes since boot, once; the next
        // report from the other moves `last_seen` past both boots.
        let unseen_boot = !prev_boot.is_empty()
            && prev_boot.split('/').next() != boot_id.split('/').next()
            && booted.is_some_and(|b| last_seen > 0 && b > last_seen);
        let (d_rx, d_tx) = if unseen_boot {
            info!("node {node_id} restarted after it was last seen; booking its counters since boot");
            (rx, tx)
        } else if prev_boot.is_empty() || prev_boot != boot_id {
            // Logged in either case: on a healthy node this is a reboot or the
            // agent summing a different set of interfaces, while one every few
            // seconds indicates two machines sharing a token or counted
            // interfaces coming and going. The value stays out of the log: it is
            // the agent's text.
            if !prev_boot.is_empty() {
                info!("node {node_id} reports a new boot_id; re-aligning");
            }
            (0, 0)
        } else {
            ((rx.saturating_sub(last_rx)).max(0), (tx.saturating_sub(last_tx)).max(0))
        };
        // Saturating rather than a plain `+`: the release profile disables
        // overflow checks, so a total near i64::MAX would wrap to a large
        // negative -- a lifetime figure that has decreased. Two paths reach this
        // column: a node's own counters, which arrive from another repository's
        // binary, and `set_traffic`, through which the panel writes corrections.
        // Clamping here covers both rather than each caller separately.
        total_rx = total_rx.saturating_add(d_rx);
        total_tx = total_tx.saturating_add(d_tx);
        month_rx = month_rx.saturating_add(d_rx);
        month_tx = month_tx.saturating_add(d_tx);
        day_rx = day_rx.saturating_add(d_rx);
        day_tx = day_tx.saturating_add(d_tx);

        // Both boundaries are calendar dates, each on its own calendar: the
        // month on the provider's (`billing_date`), "today" on the hub's.
        //
        // Never dated before a period the row already carries. The panel stamps
        // the current period with a correction, which a reading held back from
        // before the boundary would otherwise read as a new period and discard.
        // A date later than the stamp is used as it is, so a changed reset day
        // still takes effect. A stamp later than today came from a clock since
        // stepped back and is not honoured: it would hold both counters in that
        // period, which the read side answers as zero, until the date caught up.
        let now = Utc::now();
        let dated = |stored: &str, date: NaiveDate, today: NaiveDate| {
            stored
                .parse::<NaiveDate>()
                .ok()
                .filter(|stamp| *stamp <= today)
                .map_or(date, |stamp| stamp.max(date))
        };
        let billed = dated(
            &month_start,
            billing_date(at, reset_time, &billing),
            billing_date(now, reset_time, &billing),
        );
        let period = period_start(billed, reset_day).to_string();
        if month_start != period {
            // A new billing period restarts the month counter but not the total.
            month_rx = d_rx;
            month_tx = d_tx;
        }
        let day = dated(&day_start, hub.date(at), hub.date(now)).to_string();
        if day_start != day {
            day_rx = d_rx;
            day_tx = d_tx;
        }

        conn.prepare_cached(
            "UPDATE traffic SET boot_id=?2, last_rx=?3, last_tx=?4, total_rx=?5, total_tx=?6,
                            month_rx=?7, month_tx=?8, month_start=?9, day_rx=?10, day_tx=?11,
                            day_start=?12 WHERE node_id=?1",
        )?
        .execute(params![
            node_id, boot_id, rx, tx, total_rx, total_tx, month_rx, month_tx, period, day_rx, day_tx, day
        ])?;
        Ok(Traffic {
            total_rx,
            total_tx,
            month_rx,
            month_tx,
            month_start: period,
            day_rx,
            day_tx,
            next_reset: next_reset(at, reset_day, reset_time, &billing).timestamp(),
        })
    }

    /// Allows the panel to correct a total, for example after moving a node to
    /// new hardware.
    ///
    /// The corrected month figures are stamped with the current period; otherwise
    /// they would belong to whichever period the row still held, `all_traffic`
    /// would read them back as zero, and the node's next report would restart the
    /// counter and discard the correction.
    ///
    /// False when no node has this id.
    pub fn set_traffic(&self, node_id: i64, p: &TrafficPatch) -> Result<bool> {
        let hub = self.hub_zone();
        let conn = self.conn();
        let Some((reset_day, reset_time, billing)): Option<(u32, u32, String)> = conn
            .query_row(
                "SELECT traffic_reset_day, traffic_reset_time, billing_timezone FROM node WHERE id=?1",
                [node_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
        else {
            return Ok(false);
        };
        let billing = Zone::billing(&billing, &hub);
        let period = period_start(billing_date(Utc::now(), reset_time, &billing), reset_day).to_string();
        conn.execute("INSERT OR IGNORE INTO traffic (node_id) VALUES (?1)", [node_id])?;
        conn.execute(
            "UPDATE traffic SET total_rx=COALESCE(?2,total_rx), total_tx=COALESCE(?3,total_tx),
                 month_rx=COALESCE(?4,CASE WHEN month_start=?6 THEN month_rx ELSE 0 END),
                 month_tx=COALESCE(?5,CASE WHEN month_start=?6 THEN month_tx ELSE 0 END), month_start=?6
             WHERE node_id=?1",
            params![node_id, p.total_rx, p.total_tx, p.month_rx, p.month_tx, period],
        )?;
        Ok(true)
    }

    // ---- metrics ----

    pub fn insert_metric(&self, node_id: i64, ts: i64, m: &serde_json::Value) -> Result<()> {
        let f = |k: &str| m.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
        let n = |k: &str| m.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
        self.batched()?
            .prepare_cached(
                "INSERT OR REPLACE INTO metric
               (node_id, ts, cpu, mem_used, swap_used, disk_used, net_rx, net_tx, tcp, udp, procs,
                net_rx_max, net_tx_max, cpu_max, disk_read, disk_write, temp, cpu_steal)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",
            )?
            .execute(params![
                node_id,
                ts,
                f("cpu"),
                n("mem_used"),
                n("swap_used"),
                n("disk_used"),
                n("net_rx"),
                n("net_tx"),
                n("tcp"),
                n("udp"),
                n("procs"),
                n("net_rx_max"),
                n("net_tx_max"),
                f("cpu_max"),
                n("disk_read"),
                n("disk_write"),
                f("temp"),
                f("cpu_steal"),
            ])?;
        Ok(())
    }

    /// History for one node, one sample every `span.step` seconds.
    ///
    /// Bucketed rather than filtered on a multiple of `step`: rows normally land
    /// on the minute, but nothing enforces it, and a filter would return nothing
    /// for a stamp falling between grid lines.
    ///
    /// Averaged over the bucket rather than sampled from it. Keeping one row per
    /// bucket would reintroduce the 1/60 sampling the write side already rejects:
    /// the seven-day window integrated to 53.69 GB against the 27.52 GB the
    /// minutes hold, while averaging gives 28.02 GB, matching the accumulator.
    ///
    /// `swap_used`, `tcp`, `udp` and `procs` are returned although the official
    /// themes draw none of them from history: a theme the hub does not ship may.
    /// The counts are rounded, as in `fold_next`; a truncated mean would show
    /// a socket held half the bucket as none.
    ///
    /// The stamp is the bucket's start rather than a row inside it, so every
    /// series lands on one grid and the probe rows below can be shared.
    ///
    /// `net_rx_max`, `net_tx_max` and `cpu_max` are the bucket's highest rather
    /// than its mean, since a maximum of maxima loses nothing: a week's window
    /// peaks at the same rate as the minute that reached it. Each row counts as
    /// at least its own mean: rows predating the columns hold 0, and the mean,
    /// timed by the hub's arrivals rather than the agent's clock, can edge past
    /// the agent's own rates by the network's jitter.
    ///
    /// `minutes` is how many minute rows the bucket holds, against the
    /// `step / 60` it spans: a node offline for part of a bucket has its means
    /// taken over the minutes it reported, and a caller integrating the rates
    /// or showing availability needs the difference. That holds while the
    /// agent reports at least once a minute. A row is written only in a minute
    /// a report arrives, so past a 60-second `--interval` each row covers one
    /// interval and `minutes` falls in proportion: a fifth of the full count at
    /// 300 seconds.
    ///
    /// An hourly window reads the folded hours before the watermark and the
    /// minute rows after it, each hour weighted by the minutes it holds, so a
    /// bucket averages the same minutes it would have were they all still kept.
    /// The integer columns lose under one unit to the truncated hourly means.
    ///
    /// The minute rows read are the newest `DETAIL_DAYS` at most. Normally the
    /// watermark sits a few hours back, but it lags while a catch-up runs or a
    /// rollup keeps failing, and every minute row the node holds would then
    /// enter one request: 0.7–1.0 s per series at 90 days of 100 nodes during
    /// the catch-up after an upgrade, against 13–87 ms once it completes. The
    /// hours between the watermark and that week are missing from the chart
    /// until they are folded.
    pub fn metrics(&self, node_id: i64, span: Span) -> Result<Vec<serde_json::Value>> {
        let mut reader = self.reader();
        // One snapshot for every statement below. On the reader, a rollup can
        // otherwise commit between reading the watermark and reading the rows
        // on either side of it.
        let conn = reader.transaction()?;
        let row = |r: &rusqlite::Row<'_>| {
            Ok(serde_json::json!({
                "ts": r.get::<_, i64>(0)?, "cpu": r.get::<_, f64>(1)?,
                "mem_used": r.get::<_, i64>(2)?, "disk_used": r.get::<_, i64>(3)?,
                "net_rx": r.get::<_, i64>(4)?, "net_tx": r.get::<_, i64>(5)?,
                "net_rx_max": r.get::<_, i64>(6)?, "net_tx_max": r.get::<_, i64>(7)?,
                "cpu_max": r.get::<_, f64>(8)?, "minutes": r.get::<_, i64>(9)?,
                "swap_used": r.get::<_, i64>(10)?, "tcp": r.get::<_, i64>(11)?,
                "udp": r.get::<_, i64>(12)?, "procs": r.get::<_, i64>(13)?,
                "disk_read": r.get::<_, i64>(14)?, "disk_write": r.get::<_, i64>(15)?,
                "temp": r.get::<_, f64>(16)?, "cpu_steal": r.get::<_, f64>(17)?,
            }))
        };
        if !span.hourly {
            let has_chunks: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM metric_chunk WHERE node_id = ?1 AND hour_ts + 3600 > ?2)",
                params![node_id, span.since],
                |r| r.get(0),
            )?;
            if !has_chunks {
                let mut stmt = conn.prepare_cached(
                    "SELECT (MIN(ts)/?3)*?3, AVG(cpu), CAST(AVG(mem_used) AS INTEGER),
                            CAST(AVG(disk_used) AS INTEGER),
                            CAST(AVG(net_rx) AS INTEGER), CAST(AVG(net_tx) AS INTEGER),
                            MAX(MAX(net_rx, net_rx_max)), MAX(MAX(net_tx, net_tx_max)),
                            MAX(MAX(cpu, cpu_max)), COUNT(*), CAST(AVG(swap_used) AS INTEGER),
                            CAST(ROUND(AVG(tcp)) AS INTEGER), CAST(ROUND(AVG(udp)) AS INTEGER),
                            CAST(ROUND(AVG(procs)) AS INTEGER),
                            CAST(AVG(disk_read) AS INTEGER), CAST(AVG(disk_write) AS INTEGER),
                            COALESCE(AVG(NULLIF(temp, 0)), 0.0), AVG(cpu_steal)
                     FROM metric WHERE node_id=?1 AND ts>=?2 GROUP BY ts/?3 ORDER BY ts/?3",
                )?;
                let rows = stmt.query_map(params![node_id, span.since, span.step], row)?;
                return Ok(rows.collect::<Result<_, _>>()?);
            }
            return Self::metrics_from_chunks_and_raw(&conn, node_id, span);
        }
        let rolled = rolled(&conn)?.unwrap_or(i64::MIN);
        let mut stmt = conn.prepare_cached(
            "SELECT (MIN(ts)/?3)*?3, SUM(cpu*w)/SUM(w), SUM(mem_used*w)/SUM(w), SUM(disk_used*w)/SUM(w),
                    SUM(net_rx*w)/SUM(w), SUM(net_tx*w)/SUM(w), MAX(rx_max), MAX(tx_max), MAX(cpu_top), SUM(w),
                    SUM(swap_used*w)/SUM(w), CAST(ROUND(SUM(tcp*w)*1.0/SUM(w)) AS INTEGER),
                    CAST(ROUND(SUM(udp*w)*1.0/SUM(w)) AS INTEGER),
                    CAST(ROUND(SUM(procs*w)*1.0/SUM(w)) AS INTEGER),
                    SUM(disk_read*w)/SUM(w), SUM(disk_write*w)/SUM(w),
                    COALESCE(SUM(CASE WHEN temp>0 THEN temp*w END)/NULLIF(SUM(CASE WHEN temp>0 THEN w END), 0), 0.0),
                    SUM(cpu_steal*w)/SUM(w)
             FROM (SELECT ts, minutes AS w, cpu, mem_used, disk_used, net_rx, net_tx,
                          net_rx_max AS rx_max, net_tx_max AS tx_max, cpu_max AS cpu_top,
                          swap_used, tcp, udp, procs, disk_read, disk_write, temp, cpu_steal
                   FROM metric_hour WHERE node_id=?1 AND ts>=?2 AND ts<?4
                   UNION ALL
                   SELECT ts, 1, cpu, mem_used, disk_used, net_rx, net_tx,
                          MAX(net_rx, net_rx_max), MAX(net_tx, net_tx_max), MAX(cpu, cpu_max),
                          swap_used, tcp, udp, procs, disk_read, disk_write, temp, cpu_steal
                   FROM metric WHERE node_id=?1
                        AND ts>=MAX(?2, ?4, (SELECT MAX(ts) FROM metric WHERE node_id=?1) - ?5))
             GROUP BY ts/?3 ORDER BY ts/?3",
        )?;
        let rows =
            stmt.query_map(params![node_id, span.since, span.step, rolled, DETAIL_DAYS * 86_400], row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    // ---- the hourly tier ----

    /// Folds every hour whose rows are complete into the hourly tier and
    /// returns how many were folded.
    ///
    /// One hour per transaction, so a long catch-up -- the first run after an
    /// upgrade folds every hour still held in minute rows -- lets the agents'
    /// writes through between hours. At 100 nodes and four probes an hour takes
    /// about 15 ms.
    ///
    /// An hour is complete once `now` is `LATE` past its end and a row stamped
    /// after it is stored. The rows bound a clock running fast, as when the hub
    /// starts before NTP corrects an RTC kept in local time: on that clock alone
    /// the watermark would pass hours whose rows had not yet arrived, which then
    /// stay out of the tier. A fleet with nothing reporting folds nothing, and
    /// its last rows wait as minute rows until reports resume.
    ///
    /// Without a watermark it records one at the hour of the oldest minute row,
    /// so that `prune` has a watermark to respect; with no rows there is none
    /// to record, and `prune` keeps every minute row. Hours before `keep_days`
    /// are skipped rather than folded, as `prune` would drop them next.
    pub fn roll_up(&self, now: i64, keep_days: i64) -> Result<usize> {
        let newest = {
            let conn = self.conn();
            if rolled(&conn)?.is_none() {
                if let Some(from) = oldest(&conn, &["metric", "ping_record"])? {
                    let val = (from.div_euclid(3_600) * 3_600).to_string();
                    conn.execute(
                        "INSERT OR REPLACE INTO setting (key, value) VALUES (?1, ?2)",
                        params![ROLLED, &val],
                    )?;
                    self.settings
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(ROLLED.to_owned(), val);
                }
            }
            newest(&conn, &["metric", "ping_record"])?
        };
        let Some(newest) = newest else { return Ok(0) };
        let floor = (now - keep_days * 86_400).div_euclid(3_600) * 3_600;
        let last = (now - 3_600 - LATE).min(newest - 3_600);
        let mut folded = 0;
        while !halted() && self.fold_next(floor, last)? {
            let_waiters_in();
            folded += 1;
        }
        Ok(folded)
    }

    /// Folds the hour at the watermark, or at `floor` when the watermark is
    /// older, into `metric_hour` and `ping_hour` and moves the watermark past
    /// it, in one transaction: a failure leaves the hour to be folded again
    /// rather than half folded. `INSERT OR REPLACE` makes a second fold of the
    /// same hour a rewrite. False, folding nothing, once the hour is past `last`
    /// or when there is no watermark.
    ///
    /// The watermark is read here rather than carried between hours: a restore
    /// replaces it along with the rows it describes, and a stale one would skip
    /// the restored hours.
    ///
    /// By node, as the keys begin with it; `ts` alone would scan each table.
    /// The probe results are held one node's hour at a time, and only for
    /// probes that still exist: `ping_hour` refers to `ping_task`, and one row
    /// left behind by a deleted probe would otherwise fail the hour on every
    /// pass, keeping its minute rows from ever being pruned.
    ///
    /// The byte columns truncate their means, a loss under one byte; the counts
    /// round theirs, as truncating would drop a UDP socket held for half the
    /// hour.
    fn fold_next(&self, floor: i64, last: i64) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let Some(hour) = rolled(&tx)?.map(|h| h.max(floor)).filter(|&h| h <= last) else {
            return Ok(false);
        };
        let mut wrote = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO metric_hour
               (node_id, ts, minutes, cpu, cpu_max, mem_used, swap_used, disk_used, net_rx, net_tx,
                net_rx_max, net_tx_max, tcp, udp, procs, disk_read, disk_write, temp, cpu_steal)
             SELECT node_id, ?1, COUNT(*), AVG(cpu), MAX(MAX(cpu, cpu_max)), CAST(AVG(mem_used) AS INTEGER),
                    CAST(AVG(swap_used) AS INTEGER), CAST(AVG(disk_used) AS INTEGER),
                    CAST(AVG(net_rx) AS INTEGER), CAST(AVG(net_tx) AS INTEGER),
                    MAX(MAX(net_rx, net_rx_max)), MAX(MAX(net_tx, net_tx_max)),
                    CAST(ROUND(AVG(tcp)) AS INTEGER), CAST(ROUND(AVG(udp)) AS INTEGER),
                    CAST(ROUND(AVG(procs)) AS INTEGER),
                    CAST(AVG(disk_read) AS INTEGER), CAST(AVG(disk_write) AS INTEGER),
                    COALESCE(AVG(NULLIF(temp, 0)), 0.0), AVG(cpu_steal)
             FROM metric WHERE node_id IN (SELECT id FROM node) AND ts>=?1 AND ts<?1+3600
             GROUP BY node_id",
            )?
            .execute([hour])?;
        let nodes: Vec<i64> = tx
            .prepare_cached("SELECT id FROM node")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        for node in nodes {
            {
                let mut m_read = tx.prepare_cached(
                    "SELECT ts, cpu, cpu_max, mem_used, swap_used, disk_used, net_rx, net_tx,
                            net_rx_max, net_tx_max, tcp, udp, procs, disk_read, disk_write, temp, cpu_steal
                     FROM metric WHERE node_id=?1 AND ts>=?2 AND ts<?2+3600 ORDER BY ts",
                )?;
                let samples: Vec<crate::tsdb::MetricSample> = m_read
                    .query_map(params![node, hour], |r| {
                        Ok(crate::tsdb::MetricSample {
                            ts: r.get(0)?,
                            cpu: r.get(1)?,
                            cpu_max: r.get(2)?,
                            mem_used: r.get(3)?,
                            swap_used: r.get(4)?,
                            disk_used: r.get(5)?,
                            net_rx: r.get(6)?,
                            net_tx: r.get(7)?,
                            net_rx_max: r.get(8)?,
                            net_tx_max: r.get(9)?,
                            tcp: r.get(10)?,
                            udp: r.get(11)?,
                            procs: r.get(12)?,
                            disk_read: r.get(13)?,
                            disk_write: r.get(14)?,
                            temp: r.get(15)?,
                            cpu_steal: r.get(16)?,
                        })
                    })?
                    .collect::<rusqlite::Result<_>>()?;
                if !samples.is_empty() {
                    let blob = crate::tsdb::encode_chunk(&samples)?;
                    tx.prepare_cached(
                        "INSERT OR REPLACE INTO metric_chunk (node_id, hour_ts, samples, data)
                         VALUES (?1, ?2, ?3, ?4)",
                    )?
                    .execute(params![node, hour, samples.len() as i64, blob])?;
                }
            }
            let mut probes: std::collections::BTreeMap<i64, Tally> = Default::default();
            let mut read = tx.prepare_cached(
                "SELECT task_id, latency FROM ping_record
                 WHERE node_id=?1 AND ts>=?2 AND ts<?2+3600 AND task_id IN (SELECT id FROM ping_task)",
            )?;
            let mut rows = read.query(params![node, hour])?;
            while let Some(r) = rows.next()? {
                probes.entry(r.get(0)?).or_default().add(Sample::result(r.get(1)?));
            }
            let mut write = tx.prepare_cached(
                "INSERT OR REPLACE INTO ping_hour (node_id, task_id, ts, answered, lost, latency, lo, hi)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            for (task, mut t) in probes {
                let median = t.median();
                wrote +=
                    write.execute(params![node, task, hour, t.answered(), t.lost, median, t.lo, t.hi])?;
            }
        }
        // An empty hour moves the watermark to the next hour holding a row, so a
        // fleet silent for months, or a hub stopped as long, resumes in one
        // step rather than a transaction per hour it missed.
        let next = if wrote == 0 {
            edge(&tx, &["metric", "ping_record"], false, hour + 3_600)?
                .map_or(hour + 3_600, |ts| (ts.div_euclid(3_600) * 3_600).max(hour + 3_600))
        } else {
            hour + 3_600
        };
        let next_str = next.to_string();
        tx.execute(
            "INSERT OR REPLACE INTO setting (key, value) VALUES (?1, ?2)",
            params![ROLLED, &next_str],
        )?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(ROLLED.to_owned(), next_str);
        Ok(true)
    }

    /// Drops history beyond the retention window: minute rows past
    /// `DETAIL_DAYS`, or the window itself when shorter, and hourly rows past
    /// `keep_days`. Traffic totals live in their own table precisely so history
    /// can be pruned freely.
    ///
    /// A minute row outlives its window until its hour is folded, so a rollup
    /// that has fallen behind costs disk rather than history.
    ///
    /// Per node, as the keys begin with `node_id`: `ts < ?` alone scans the whole
    /// table, 25 s at 90 days of 100 nodes against 86 ms by seek. The node table
    /// lists every node with rows: `metric` and the hourly tables cascade from
    /// it, `delete_node` clears `ping_record`, and `insert_pings` writes only for
    /// probes assigned to an existing node.
    ///
    /// Minute rows are deleted at most one node's day per statement, with the
    /// lock the agents write through released in between. An hourly pass
    /// deletes an hour and is one statement per table; the first pass after an
    /// upgrade deletes everything past the week, which in one statement would
    /// hold the lock for 37.8 s at 90 days of 100 nodes, and a node at a time
    /// 0.9 s each.
    ///
    /// Hourly rows are deleted a node at a time, one statement per table:
    /// lowering the window from a year to a month deletes 8,040 and 32,160 rows
    /// of a node with four probes, 24 ms each. A day per statement would spend
    /// 0.96 s per node on the lookups and pauses in between, 4.8 minutes at 300
    /// nodes ahead of the `VACUUM` that usually follows.
    ///
    /// The watermark is read with each statement: a restore can replace it,
    /// and the minute rows it guards, between two of them.
    pub fn prune(&self, keep_days: i64) -> Result<usize> {
        let now = Utc::now().timestamp();
        let nodes: Vec<i64> = self
            .conn()
            .prepare_cached("SELECT id FROM node")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        let minutes = now - keep_days.min(DETAIL_DAYS) * 86_400;
        let chunk_cutoff = minutes.div_euclid(3_600) * 3_600;
        let hours = now - keep_days * 86_400;
        let mut pruned = 0;
        for id in nodes {
            for (table, cutoff, guarded) in [
                ("metric", minutes, true),
                ("ping_record", minutes, true),
                ("metric_hour", hours, false),
                ("ping_hour", hours, false),
            ] {
                loop {
                    if halted() {
                        return Ok(pruned);
                    }
                    let conn = self.conn();
                    let before =
                        if guarded { cutoff.min(rolled(&conn)?.unwrap_or(i64::MIN)) } else { cutoff };
                    let first: Option<i64> = conn
                        .prepare_cached(&format!("SELECT MIN(ts) FROM {table} WHERE node_id=?1"))?
                        .query_row([id], |r| r.get(0))?;
                    let Some(first) = first.filter(|&ts| ts < before) else { break };
                    pruned += conn
                        .prepare_cached(&format!("DELETE FROM {table} WHERE node_id=?1 AND ts<?2"))?
                        .execute(params![id, if guarded { before.min(first + 86_400) } else { before }])?;
                    drop(conn);
                    let_waiters_in();
                }
            }
            if !halted() {
                let conn = self.conn();
                let before_chunk = chunk_cutoff.min(rolled(&conn)?.unwrap_or(i64::MIN));
                pruned += conn
                    .prepare_cached("DELETE FROM metric_chunk WHERE node_id = ?1 AND hour_ts < ?2")?
                    .execute(params![id, before_chunk])?;
                drop(conn);
                let_waiters_in();
            }
        }
        if !halted() {
            let conn = self.conn();
            pruned += conn
                .prepare_cached("DELETE FROM push_sample WHERE ts < ?1")?
                .execute([now.saturating_sub(7 * 86_400)])?;
        }
        Ok(pruned)
    }

    /// Compacts folded `metric` rows older than `now - hot_secs` that already
    /// have a Gorilla-encoded `metric_chunk` row. Leaves recent hot rows in
    /// `metric` untouched and never deletes unfolded hours.
    pub fn compact_chunks(&self, now: i64, hot_secs: i64) -> Result<usize> {
        let nodes: Vec<i64> = self
            .conn()
            .prepare_cached("SELECT id FROM node")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        let cutoff = (now - hot_secs.max(0)).div_euclid(3_600) * 3_600;
        let mut compacted = 0usize;
        for id in nodes {
            if halted() {
                return Ok(compacted);
            }
            let hours: Vec<i64> = {
                let conn = self.conn();
                let Some(rolled_at) = rolled(&conn)? else { continue };
                let before = cutoff.min(rolled_at);
                let first: Option<i64> = conn
                    .prepare_cached("SELECT MIN(ts) FROM metric WHERE node_id = ?1")?
                    .query_row([id], |r| r.get(0))?;
                let Some(first_ts) = first.filter(|&ts| ts < before) else { continue };
                let from_hour = first_ts.div_euclid(3_600) * 3_600;
                let collected: Vec<i64> = conn
                    .prepare_cached(
                        "SELECT hour_ts FROM metric_chunk
                         WHERE node_id = ?1 AND hour_ts >= ?2 AND hour_ts < ?3
                         ORDER BY hour_ts",
                    )?
                    .query_map(params![id, from_hour, before], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                collected
            };
            for hour_ts in hours {
                if halted() {
                    return Ok(compacted);
                }
                let conn = self.conn();
                let row: Option<(i64, Vec<u8>)> = conn.query_row(
                    "SELECT samples, data FROM metric_chunk WHERE node_id = ?1 AND hour_ts = ?2",
                    params![id, hour_ts],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                ).optional()?;
                let Some((expected, blob)) = row else { continue };
                let Ok(samples) = checked_metric_chunk(hour_ts, expected, &blob) else {
                    warn!("keeping raw metrics for corrupt chunk: node={id} hour={hour_ts}");
                    continue;
                };
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM metric WHERE node_id = ?1 AND ts >= ?2 AND ts < ?2 + 3600",
                    params![id, hour_ts], |r| r.get(0),
                )?;
                if count != samples.len() as i64 {
                    continue;
                }
                let deleted = conn.execute(
                    "DELETE FROM metric WHERE node_id = ?1 AND ts >= ?2 AND ts < ?2 + 3600",
                    params![id, hour_ts],
                )?;
                drop(conn);
                compacted += deleted;
                if deleted > 0 {
                    let_waiters_in();
                }
            }
        }
        Ok(compacted)
    }

    fn metrics_from_chunks_and_raw(
        conn: &Connection,
        node_id: i64,
        span: Span,
    ) -> Result<Vec<serde_json::Value>> {
        let mut merged: std::collections::BTreeMap<i64, crate::tsdb::MetricSample> =
            std::collections::BTreeMap::new();
        {
            let mut c_stmt = conn.prepare_cached(
                "SELECT hour_ts, samples, data FROM metric_chunk
                 WHERE node_id = ?1 AND hour_ts + 3600 > ?2
                 ORDER BY hour_ts",
            )?;
            let mut c_rows = c_stmt.query(params![node_id, span.since])?;
            while let Some(r) = c_rows.next()? {
                let hour: i64 = r.get(0)?;
                let count: i64 = r.get(1)?;
                let blob: Vec<u8> = r.get(2)?;
                let Ok(samples) = checked_metric_chunk(hour, count, &blob) else {
                    warn!("skipping corrupt metric chunk: node={node_id} hour={hour}");
                    continue;
                };
                for s in samples {
                    if s.ts >= span.since {
                        merged.insert(s.ts, s);
                    }
                }
            }
        }
        {
            let mut m_stmt = conn.prepare_cached(
                "SELECT ts, cpu, cpu_max, mem_used, swap_used, disk_used, net_rx, net_tx,
                        net_rx_max, net_tx_max, tcp, udp, procs, disk_read, disk_write, temp, cpu_steal
                 FROM metric WHERE node_id = ?1 AND ts >= ?2 ORDER BY ts",
            )?;
            let mut m_rows = m_stmt.query(params![node_id, span.since])?;
            while let Some(r) = m_rows.next()? {
                let s = crate::tsdb::MetricSample {
                    ts: r.get(0)?,
                    cpu: r.get(1)?,
                    cpu_max: r.get(2)?,
                    mem_used: r.get(3)?,
                    swap_used: r.get(4)?,
                    disk_used: r.get(5)?,
                    net_rx: r.get(6)?,
                    net_tx: r.get(7)?,
                    net_rx_max: r.get(8)?,
                    net_tx_max: r.get(9)?,
                    tcp: r.get(10)?,
                    udp: r.get(11)?,
                    procs: r.get(12)?,
                    disk_read: r.get(13)?,
                    disk_write: r.get(14)?,
                    temp: r.get(15)?,
                    cpu_steal: r.get(16)?,
                };
                merged.insert(s.ts, s);
            }
        }
        let step = span.step.max(1);
        struct BucketAcc {
            min_ts: i64,
            count: i64,
            sum_cpu: f64,
            max_cpu: f64,
            sum_mem: i128,
            sum_swap: i128,
            sum_disk: i128,
            sum_rx: i128,
            sum_tx: i128,
            max_rx: i64,
            max_tx: i64,
            sum_tcp: i128,
            sum_udp: i128,
            sum_procs: i128,
            sum_dread: i128,
            sum_dwrite: i128,
            sum_temp: f64,
            temp_count: i64,
            sum_steal: f64,
        }
        let mut buckets: std::collections::BTreeMap<i64, BucketAcc> = std::collections::BTreeMap::new();
        for s in merged.into_values() {
            let key = s.ts / step;
            let rx_top = s.net_rx.max(s.net_rx_max);
            let tx_top = s.net_tx.max(s.net_tx_max);
            let cpu_top = s.cpu.max(s.cpu_max);
            let entry = buckets.entry(key).or_insert_with(|| BucketAcc {
                min_ts: s.ts,
                count: 0,
                sum_cpu: 0.0,
                max_cpu: cpu_top,
                sum_mem: 0,
                sum_swap: 0,
                sum_disk: 0,
                sum_rx: 0,
                sum_tx: 0,
                max_rx: rx_top,
                max_tx: tx_top,
                sum_tcp: 0,
                sum_udp: 0,
                sum_procs: 0,
                sum_dread: 0,
                sum_dwrite: 0,
                sum_temp: 0.0,
                temp_count: 0,
                sum_steal: 0.0,
            });
            if s.ts < entry.min_ts {
                entry.min_ts = s.ts;
            }
            entry.count += 1;
            entry.sum_cpu += s.cpu;
            if cpu_top > entry.max_cpu {
                entry.max_cpu = cpu_top;
            }
            entry.sum_mem += i128::from(s.mem_used);
            entry.sum_swap += i128::from(s.swap_used);
            entry.sum_disk += i128::from(s.disk_used);
            entry.sum_rx += i128::from(s.net_rx);
            entry.sum_tx += i128::from(s.net_tx);
            if rx_top > entry.max_rx {
                entry.max_rx = rx_top;
            }
            if tx_top > entry.max_tx {
                entry.max_tx = tx_top;
            }
            entry.sum_tcp += i128::from(s.tcp);
            entry.sum_udp += i128::from(s.udp);
            entry.sum_procs += i128::from(s.procs);
            entry.sum_dread += i128::from(s.disk_read);
            entry.sum_dwrite += i128::from(s.disk_write);
            if s.temp != 0.0 {
                entry.sum_temp += s.temp;
                entry.temp_count += 1;
            }
            entry.sum_steal += s.cpu_steal;
        }
        let mut out = Vec::with_capacity(buckets.len());
        for (_, b) in buckets {
            let cnt_f = b.count as f64;
            let avg_trunc = |sum: i128| -> i64 { (sum as f64 / cnt_f) as i64 };
            let avg_round = |sum: i128| -> i64 { (sum as f64 / cnt_f).round() as i64 };
            let temp = if b.temp_count > 0 { b.sum_temp / b.temp_count as f64 } else { 0.0 };
            out.push(serde_json::json!({
                "ts": (b.min_ts / step) * step,
                "cpu": b.sum_cpu / cnt_f,
                "mem_used": avg_trunc(b.sum_mem),
                "disk_used": avg_trunc(b.sum_disk),
                "net_rx": avg_trunc(b.sum_rx),
                "net_tx": avg_trunc(b.sum_tx),
                "net_rx_max": b.max_rx,
                "net_tx_max": b.max_tx,
                "cpu_max": b.max_cpu,
                "minutes": b.count,
                "swap_used": avg_trunc(b.sum_swap),
                "tcp": avg_round(b.sum_tcp),
                "udp": avg_round(b.sum_udp),
                "procs": avg_round(b.sum_procs),
                "disk_read": avg_trunc(b.sum_dread),
                "disk_write": avg_trunc(b.sum_dwrite),
                "temp": temp,
                "cpu_steal": b.sum_steal / cnt_f,
            }));
        }
        Ok(out)
    }

    // ---- ping ----

    pub fn ping_tasks(&self) -> Result<Vec<PingTask>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, target, interval, auto_join, kind, expect_code, expect_keyword,
                    last_cert_days, last_status, last_jitter, card_pin, chain
             FROM ping_task ORDER BY sort, id",
        )?;
        let tasks: Vec<PingTask> = stmt
            .query_map([], |r| {
                Ok(PingTask {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    target: r.get(2)?,
                    interval: r.get(3)?,
                    nodes: Vec::new(),
                    auto_join: r.get(4)?,
                    kind: r.get(5)?,
                    expect_code: r.get(6)?,
                    expect_keyword: r.get(7)?,
                    last_cert_days: r.get(8)?,
                    last_status: r.get(9)?,
                    last_jitter: r.get(10)?,
                    card_pin: r.get::<_, i64>(11)? != 0,
                    chain: r.get(12)?,
                    base: None,
                })
            })?
            .collect::<Result<_, _>>()?;
        drop(stmt);
        let mut stmt = conn.prepare("SELECT node_id FROM ping_node WHERE task_id=?1")?;
        tasks
            .into_iter()
            .map(|mut t| {
                t.nodes = stmt.query_map([t.id], |r| r.get(0))?.collect::<Result<_, _>>()?;
                Ok(t)
            })
            .collect()
    }

    /// The maximum number of probes one node may be assigned.
    ///
    /// The agent enforces the same limit: `MAX_PING_TASKS` in that repository
    /// caps the list it will run, since a compromised or buggy hub could
    /// otherwise ask a node for hundreds of outbound connects per second. That
    /// cap is a defence and remains, but on its own it truncates silently,
    /// leaving one line in the node's journal while the hub continues pushing
    /// probes that never run and drawing charts that stay empty.
    ///
    /// The hub knows the total, so the hub issues the refusal. The two must stay
    /// in step; the agent's copy is the backstop rather than the message.
    pub const MAX_PROBES_PER_NODE: i64 = 64;

    /// The shortest probe interval in seconds. The agent clamps to the same
    /// floor, so together with [`Self::MAX_PROBES_PER_NODE`] it bounds how many
    /// results an honest node can send.
    pub const MIN_PROBE_INTERVAL: i64 = 5;

    /// A ticked node deleted before the save reached the hub. The panel's list
    /// drops it within one push, so saving again succeeds.
    const DELETED_TICKED: &str = "勾选的节点里有已被删除的，等列表刷新后再保存";

    /// Replaces the assignments wholesale, or with `base` applies only what
    /// changed from it. Either way in one transaction: failing between the
    /// deletes and the inserts would unassign nodes from a probe the panel still
    /// lists them under.
    pub fn save_ping_task(&self, t: &PingTask) -> Result<i64> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let id = Self::save_ping_task_in(&tx, t)?;
        tx.commit()?;
        let issued_new = (t.id <= 0).then_some(id);
        if let Some(new_id) = issued_new {
            self.settings
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .insert("ping_task_id_issued".to_owned(), new_id.to_string());
        }
        Ok(id)
    }

    pub(crate) fn save_ping_task_in(tx: &rusqlite::Transaction<'_>, t: &PingTask) -> Result<i64> {
        let kind = if t.kind.is_empty() { "tcp" } else { t.kind.as_str() };
        let id = if t.id > 0 {
            let updated = tx.execute(
                "UPDATE ping_task
                 SET last_cert_days = CASE WHEN target=?3 AND kind=?6 THEN last_cert_days ELSE NULL END,
                     last_status = CASE WHEN target=?3 AND kind=?6 THEN last_status ELSE NULL END,
                     last_jitter = CASE WHEN target=?3 AND kind=?6 THEN last_jitter ELSE NULL END,
                     name=?2, target=?3, interval=?4, auto_join=?5, kind=?6,
                     expect_code=?7, expect_keyword=?8, card_pin=?9, chain=?10
                 WHERE id=?1",
                params![
                    t.id,
                    t.name,
                    t.target,
                    t.interval,
                    t.auto_join,
                    kind,
                    t.expect_code,
                    t.expect_keyword,
                    i64::from(t.card_pin),
                    t.chain
                ],
            )?;
            // Deleted from another session. Without this the first assignment
            // would fail on the task's foreign key and be reported against a
            // node, or, with none, the save would report success.
            if updated == 0 {
                refuse!("监控不存在，可能已被删除");
            }
            t.id
        } else {
            // At the end.
            let id = next_id(tx, "ping_task")?;
            tx.execute(
                "INSERT INTO ping_task
                   (id, name, target, interval, auto_join, sort, kind, expect_code, expect_keyword, card_pin, chain)
                 VALUES (?5,?1,?2,?3,?4,(SELECT COALESCE(MAX(sort),-1)+1 FROM ping_task),?6,?7,?8,?9,?10)",
                params![
                    t.name,
                    t.target,
                    t.interval,
                    t.auto_join,
                    id,
                    kind,
                    t.expect_code,
                    t.expect_keyword,
                    i64::from(t.card_pin),
                    t.chain
                ],
            )?;
            id
        };
        let added: Vec<i64> = match &t.base {
            Some(base) if t.id > 0 => {
                for node in base.iter().filter(|n| !t.nodes.contains(n)) {
                    tx.execute("DELETE FROM ping_node WHERE task_id=?1 AND node_id=?2", params![id, node])?;
                }
                t.nodes.iter().filter(|n| !base.contains(n)).copied().collect()
            }
            _ => {
                tx.execute("DELETE FROM ping_node WHERE task_id=?1", [id])?;
                t.nodes.clone()
            }
        };
        for node in &added {
            // OR IGNORE covers a node that joined while the editor was open and
            // was then ticked. It does not cover the foreign key, which remains
            // the check, turned from SQLite's "FOREIGN KEY constraint failed"
            // into something the panel can show. Not by id, which the panel never
            // shows, nor by name, which went with the row; the panel drops a
            // deleted node from what it sends once its list catches up.
            tx.execute(
                "INSERT OR IGNORE INTO ping_node (task_id, node_id) VALUES (?1,?2)",
                params![id, node],
            )
            .map_err(|e| match e.sqlite_error_code() {
                Some(rusqlite::ErrorCode::ConstraintViolation) => {
                    anyhow::Error::from(e).context(crate::Shown(Self::DELETED_TICKED.to_owned()))
                }
                _ => e.into(),
            })?;
        }
        Self::refuse_crowded(tx, None)?;
        // The next node created receives every auto-joining probe at once.
        let joining: i64 =
            tx.query_row("SELECT COUNT(*) FROM ping_task WHERE auto_join", [], |r| r.get(0))?;
        if joining > Self::MAX_PROBES_PER_NODE {
            refuse!("新节点会自动加入 {joining} 个探测任务，agent 最多只跑 {} 个", Self::MAX_PROBES_PER_NODE);
        }
        Ok(id)
    }

    /// Refuses a write that leaves some node over [`Self::MAX_PROBES_PER_NODE`],
    /// or `node` alone when the write touched only that node's rows: another
    /// node already over the limit is not this edit's to fix.
    ///
    /// Queried from the table after the rows are in rather than counted from the
    /// request: an update changes the caller's own assignments, so arithmetic on
    /// the way in would have to subtract them again. Run inside the write's
    /// transaction, so refusing rolls it back. By name: the panel identifies
    /// nodes by name and never shows an id.
    fn refuse_crowded(tx: &rusqlite::Transaction, node: Option<i64>) -> Result<()> {
        let crowded: Option<String> = tx
            .query_row(
                "SELECT n.name FROM ping_node p JOIN node n ON n.id = p.node_id
                 WHERE ?2 IS NULL OR p.node_id = ?2
                 GROUP BY p.node_id HAVING COUNT(*) > ?1 LIMIT 1",
                params![Self::MAX_PROBES_PER_NODE, node],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(node) = crowded {
            refuse!(
                "节点「{node}」会被分配超过 {} 个探测任务，agent 最多只跑这么多，多出来的会被静默丢掉",
                Self::MAX_PROBES_PER_NODE
            );
        }
        Ok(())
    }

    /// One node's probes, edited from the node's side: `save_ping_task` with
    /// the roles swapped. Only the change from `base` is applied, as there, so a
    /// probe assigned to this node elsewhere while the editor was open keeps the
    /// assignment. `false` when the node does not exist.
    pub fn set_node_ping_tasks(&self, node: i64, tasks: &[i64], base: &[i64]) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        if tx.query_row("SELECT 1 FROM node WHERE id=?1", [node], |_| Ok(())).optional()?.is_none() {
            return Ok(false);
        }
        for task in base.iter().filter(|t| !tasks.contains(t)) {
            tx.execute("DELETE FROM ping_node WHERE task_id=?1 AND node_id=?2", params![task, node])?;
        }
        for task in tasks.iter().filter(|t| !base.contains(t)) {
            // The node was checked above, so a key failing here is the probe.
            tx.execute(
                "INSERT OR IGNORE INTO ping_node (task_id, node_id) VALUES (?1,?2)",
                params![task, node],
            )
            .map_err(|e| match e.sqlite_error_code() {
                Some(rusqlite::ErrorCode::ConstraintViolation) => {
                    anyhow::Error::from(e).context(crate::Shown("有监控已被删除，刷新后重试".into()))
                }
                _ => e.into(),
            })?;
        }
        Self::refuse_crowded(&tx, Some(node))?;
        tx.commit()?;
        Ok(true)
    }

    /// Atomically binds or unbinds `task_ids` across every node in `node_ids`.
    /// Returns the number of `ping_node` rows inserted or deleted.
    pub fn batch_bind_ping_tasks(&self, node_ids: &[i64], task_ids: &[i64], bind: bool) -> Result<usize> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        for &node_id in node_ids {
            if tx.query_row("SELECT 1 FROM node WHERE id=?1", [node_id], |_| Ok(())).optional()?.is_none() {
                return Err(anyhow::Error::msg(crate::Shown("有节点已被删除，刷新后重试".into())));
            }
        }
        let mut affected = 0usize;
        if bind {
            for &task_id in task_ids {
                if tx.query_row("SELECT 1 FROM ping_task WHERE id=?1", [task_id], |_| Ok(())).optional()?.is_none() {
                    return Err(anyhow::Error::msg(crate::Shown("有监控已被删除，刷新后重试".into())));
                }
            }
            for &node_id in node_ids {
                for &task_id in task_ids {
                    affected += tx.execute(
                        "INSERT OR IGNORE INTO ping_node (task_id, node_id) VALUES (?1,?2)",
                        params![task_id, node_id],
                    )?;
                }
                Self::refuse_crowded(&tx, Some(node_id))?;
            }
        } else {
            for &node_id in node_ids {
                for &task_id in task_ids {
                    affected += tx.execute(
                        "DELETE FROM ping_node WHERE task_id=?1 AND node_id=?2",
                        params![task_id, node_id],
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(affected)
    }

    /// Deletes a probe and the results filed under it.
    ///
    /// Deletes the `ping_task` row first (cascading `ping_node` and `ping_hour`
    /// so no further `ping_record` rows can be filed for it), then sweeps
    /// `ping_record` one node at a time, releasing the writer lock between
    /// nodes so large fleets never suffer a multi-second write stall.
    pub fn delete_ping_task(&self, id: i64) -> Result<()> {
        let nodes: Vec<i64> = {
            let conn = self.conn();
            conn.execute("DELETE FROM ping_task WHERE id=?1", [id])?;
            let mut stmt = conn.prepare_cached("SELECT id FROM node")?;
            let rows = stmt.query_map([], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        for (i, node_id) in nodes.iter().enumerate() {
            {
                let conn = self.conn();
                conn.prepare_cached("DELETE FROM ping_record WHERE node_id = ?1 AND task_id = ?2")?
                    .execute(params![node_id, id])?;
            }
            if i + 1 < nodes.len() {
                let_waiters_in();
            }
        }
        self.conn().execute("DELETE FROM ping_record WHERE task_id = ?1", [id])?;
        Ok(())
    }

    /// The task list pushed to one agent.
    pub fn ping_tasks_for(&self, node_id: i64) -> Result<Vec<serde_json::Value>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT t.id, t.target, t.interval, t.kind, t.expect_code, t.expect_keyword
             FROM ping_task t
             JOIN ping_node n ON n.task_id = t.id WHERE n.node_id = ?1 ORDER BY t.id",
        )?;
        let rows = stmt.query_map([node_id], |r| {
            Ok(serde_json::json!({
                "id": r.get::<_, i64>(0)?,
                "target": r.get::<_, String>(1)?,
                "interval": r.get::<_, i64>(2)?,
                "kind": r.get::<_, String>(3)?,
                "expect_code": r.get::<_, i64>(4)?,
                "expect_keyword": r.get::<_, String>(5)?,
            }))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Updates `last_status`, `last_cert_days`, and/or `last_jitter` reported
    /// by an assigned node for a probe task inside the open write batch.
    pub fn update_ping_task_meta(
        &self,
        node_id: i64,
        task_id: i64,
        status_code: Option<i64>,
        cert_days: Option<i64>,
        jitter_ms: Option<i64>,
    ) -> Result<()> {
        if status_code.is_none() && cert_days.is_none() && jitter_ms.is_none() {
            return Ok(());
        }
        self.batched()?
            .prepare_cached(
                "UPDATE ping_task
                 SET last_status = COALESCE(?3, last_status),
                     last_cert_days = COALESCE(?4, last_cert_days),
                     last_jitter = COALESCE(?5, last_jitter)
                 WHERE id = ?1 AND EXISTS (SELECT 1 FROM ping_node WHERE task_id = ?1 AND node_id = ?2)",
            )?
            .execute(params![task_id, node_id, status_code, cert_days, jitter_ms])?;
        Ok(())
    }

    pub fn record_ssh_event(&self, node_id: i64, id: &str, addr: &str, now: i64) -> Result<bool> {
        let conn = self.conn();
        conn.execute(
            "DELETE FROM agent_event WHERE node_id = ?1 AND kind = 'ssh_login' AND received_at < ?2",
            params![node_id, now.saturating_sub(7 * 86_400)],
        )?;
        let stored = conn.execute(
            "INSERT OR IGNORE INTO agent_event (node_id, kind, event_key, detail, received_at)
             SELECT id, 'ssh_login', ?2, ?3, ?4 FROM node WHERE id = ?1 AND (probe_extra & 4) != 0
               AND (SELECT COUNT(*) FROM agent_event WHERE node_id = ?1 AND kind = 'ssh_login') < 4096",
            params![node_id, id, addr, now],
        )?;
        Ok(stored != 0)
    }

    pub fn apply_chain_alert(&self, node_id: i64, task_id: i64, chain_ok: bool, now: i64) -> Result<bool> {
        let key = task_id.to_string();
        let conn = self.conn();
        if chain_ok {
            conn.execute(
                "DELETE FROM agent_event WHERE node_id = ?1 AND kind = 'tls_chain' AND event_key = ?2
                 AND EXISTS (SELECT 1 FROM ping_node WHERE task_id = ?3 AND node_id = ?1)",
                params![node_id, key, task_id],
            )?;
            return Ok(false);
        }
        let written = conn.execute(
            "INSERT INTO agent_event (node_id, kind, event_key, received_at)
             SELECT ?1, 'tls_chain', ?2, ?4 FROM ping_node AS assignment
             JOIN ping_task AS task ON task.id = assignment.task_id
             JOIN node ON node.id = assignment.node_id
             WHERE assignment.node_id = ?1 AND task.id = ?3 AND task.kind = 'http' AND node.mute_until <= ?4
             ON CONFLICT (node_id, kind, event_key) DO UPDATE SET received_at = excluded.received_at
             WHERE agent_event.received_at <= excluded.received_at - 86400",
            params![node_id, key, task_id, now],
        )?;
        Ok(written != 0)
    }

    /// Probe names keyed by id, for labelling one node's latency chart. Names
    /// only: targets and node assignments remain behind `Admin`.
    ///
    /// Restricted to the probes assigned to that node, the only ones its chart
    /// has samples to label. A probe name is operator-supplied text that
    /// routinely carries a hostname or a customer, and the rest of the table
    /// belongs to nodes this caller may not be able to see.
    pub fn ping_task_names(&self, node_id: i64) -> Result<serde_json::Value> {
        let conn = self.reader();
        let mut stmt = conn.prepare(
            "SELECT id, name FROM ping_task WHERE id IN (SELECT task_id FROM ping_node WHERE node_id=?1)",
        )?;
        let rows = stmt.query_map([node_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        let mut names = serde_json::Map::new();
        for row in rows {
            let (id, name) = row?;
            names.insert(id.to_string(), serde_json::json!(name));
        }
        Ok(serde_json::Value::Object(names))
    }

    /// Public-safe probe metadata keyed by task id for one node (`kind`,
    /// `chain`, `interval`, `card_pin`). Never exposes `target`.
    pub fn ping_task_meta(&self, node_id: i64) -> Result<serde_json::Value> {
        let conn = self.reader();
        let mut stmt = conn.prepare(
            "SELECT id, kind, chain, interval, card_pin
             FROM ping_task
             WHERE id IN (SELECT task_id FROM ping_node WHERE node_id=?1)",
        )?;
        let rows = stmt.query_map([node_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)? != 0,
            ))
        })?;
        let mut meta = serde_json::Map::new();
        for row in rows {
            let (id, kind, chain, interval, card_pin) = row?;
            meta.insert(
                id.to_string(),
                serde_json::json!({
                    "kind": kind,
                    "chain": chain,
                    "interval": interval,
                    "card_pin": card_pin,
                }),
            );
        }
        Ok(serde_json::Value::Object(meta))
    }

    /// Recent sparkline samples for each visible node's first card-pinned probe
    /// (`card_pin != 0`). Never exposes `ping_task.target`.
    pub fn focus_probes(
        &self,
        full: bool,
        limit: usize,
        only_nodes: Option<&HashSet<i64>>,
    ) -> Result<serde_json::Value> {
        let limit = limit.clamp(12, 60) as i64;
        let mut reader = self.reader();
        let conn = reader.transaction()?;

        let node_sql = if full || only_nodes.is_some() {
            "SELECT id FROM node ORDER BY sort, id"
        } else {
            "SELECT id FROM node WHERE public != 0 ORDER BY sort, id"
        };
        let mut node_ids: Vec<i64> = conn
            .prepare_cached(node_sql)?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        if let Some(allowed) = only_nodes {
            node_ids.retain(|id| allowed.contains(id));
        }

        let visible_set: HashSet<i64> = node_ids.iter().copied().collect();
        let mut pinned_by_node: HashMap<i64, (i64, String, String, String, i64)> = HashMap::new();
        {
            let mut pinned_stmt = conn.prepare_cached(
                "SELECT pn.node_id, t.id, t.name, t.kind, t.chain, t.interval
                 FROM ping_task t
                 JOIN ping_node pn ON pn.task_id = t.id
                 WHERE t.card_pin != 0
                 ORDER BY t.sort, t.id",
            )?;
            let mut rows = pinned_stmt.query([])?;
            while let Some(r) = rows.next()? {
                let nid: i64 = r.get(0)?;
                if visible_set.contains(&nid) {
                    pinned_by_node.entry(nid).or_insert((
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ));
                }
            }
        }
        let mut sample_stmt = conn.prepare_cached(
            "SELECT ts, latency FROM ping_record
             WHERE node_id = ?1 AND task_id = ?2
             ORDER BY ts DESC
             LIMIT ?3",
        )?;

        let mut probes = serde_json::Map::new();
        for node_id in node_ids {
            let Some((task_id, name, kind, chain, interval)) = pinned_by_node.remove(&node_id) else {
                continue;
            };
            let mut samples: Vec<(i64, i64)> = sample_stmt
                .query_map(params![node_id, task_id, limit], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?;
            samples.reverse();

            let total = samples.len();
            let failed = samples.iter().filter(|(_, lat)| *lat < 0).count();
            let fail_rate = if total == 0 {
                0.0
            } else {
                (failed as f64 * 1000.0 / total as f64).round() / 10.0
            };
            // Reflect actual latest sample state: if the newest sample failed, latest_ms is None.
            let latest_ms = samples.last().and_then(|&(_, lat)| (lat >= 0).then_some(lat));
            let bars: Vec<serde_json::Value> = samples
                .iter()
                .map(|&(ts, lat)| {
                    serde_json::json!({
                        "ts": ts,
                        "ms": if lat >= 0 { Some(lat) } else { None },
                        "ok": lat >= 0,
                    })
                })
                .collect();

            probes.insert(
                node_id.to_string(),
                serde_json::json!({
                    "source": "ping",
                    "task_id": task_id,
                    "name": name,
                    "kind": kind,
                    "chain": chain,
                    "interval": interval,
                    "latest_ms": latest_ms,
                    "fail_rate": fail_rate,
                    "bars": bars,
                }),
            );
        }

        Ok(serde_json::json!({ "probes": probes }))
    }

    /// Files a node's probe results as `(task_id, ts, latency)`, each only under a
    /// probe this node is assigned. A result for anything else is dropped rather
    /// than treated as an error, since the agent can do nothing useful with the
    /// distinction.
    ///
    /// One transaction for the batch: the session gathers a minute of results and
    /// files them together, since each commit writes at least one page.
    ///
    /// The assignment is tested inside the statement because that is the only
    /// place it is atomic with the write: `ping_record` carries no foreign key,
    /// being WITHOUT ROWID and keyed for the chart query. Two cases arrive
    /// without an assignment. A result already in flight when the panel deleted
    /// its probe, which would otherwise land after `delete_ping_task` swept the
    /// history and stay behind under an id no probe holds.
    /// And a node token in the wrong hands: `task_id` is chosen by the reporter,
    /// so without the test the rows it could create would be unbounded.
    ///
    /// The chart's `task_id IN (assignments)` filter hides both afterwards, but
    /// does not prevent the write or its storage.
    pub fn insert_pings(&self, node_id: i64, results: &[(i64, i64, i64)]) -> Result<()> {
        let conn = self.batched()?;
        let mut assigned_stmt = conn.prepare_cached(
            "SELECT t.chain
             FROM ping_task t
             JOIN ping_node pn ON pn.task_id = t.id
             WHERE t.id = ?1 AND pn.node_id = ?2",
        )?;
        let mut insert = conn.prepare_cached(
            "INSERT OR REPLACE INTO ping_record (node_id, task_id, ts, latency)
             VALUES (?1, ?2, ?3, ?4)",
        )?;
        let mut pm_read = conn.prepare_cached(
            "SELECT alert_after, fail_streak, down_since FROM push_monitor WHERE id = ?1",
        )?;
        let mut pm_upd = conn.prepare_cached(
            "UPDATE push_monitor
             SET last_push_at = ?2, last_status = ?3, last_ping_ms = ?4, last_msg = ?5,
                 down_since = ?6, fail_streak = ?7
             WHERE id = ?1",
        )?;
        let mut pm_sample = conn.prepare_cached(
            "INSERT OR REPLACE INTO push_sample (monitor_id, ts, ok, ping_ms, msg)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        let mut pm_prune = conn.prepare_cached(
            "DELETE FROM push_sample WHERE monitor_id = ?1 AND ts < ?2",
        )?;

        for &(task_id, ts, latency) in results {
            let chain: Option<String> = assigned_stmt
                .query_row(params![task_id, node_id], |r| r.get(0))
                .optional()?;
            let Some(chain) = chain else {
                continue;
            };
            if let Some(pm_id) = chain
                .trim()
                .strip_prefix("push:")
                .and_then(|s| s.trim().parse::<i64>().ok())
            {
                if let Some((alert_after, fail_streak, prev_down)) = pm_read
                    .query_row([pm_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))
                    .optional()?
                {
                    let ok = latency >= 0;
                    let status = if ok { "ok" } else { "fail" };
                    let ping_ms = ok.then_some(latency);
                    let msg = if ok { "AGENT_PROBE_OK" } else { "AGENT_PROBE_TIMEOUT" };
                    let threshold = alert_after.max(1);
                    let (next_streak, next_down) = if ok {
                        (0, 0)
                    } else {
                        let s = fail_streak.saturating_add(1);
                        let d = if prev_down > 0 {
                            prev_down
                        } else if s >= threshold {
                            ts
                        } else {
                            0
                        };
                        (s, d)
                    };
                    pm_upd.execute(params![pm_id, ts, status, ping_ms, msg, next_down, next_streak])?;
                    pm_sample.execute(params![pm_id, ts, i64::from(ok), ping_ms, msg])?;
                    pm_prune.execute(params![pm_id, ts.saturating_sub(7 * 86_400)])?;
                }
                continue;
            }
            insert.execute(params![node_id, task_id, ts, latency])?;
        }
        Ok(())
    }

    /// Probe results for one node, one sample per probe per `step` seconds: the
    /// bucket's median round trip, its range, and the proportion lost.
    ///
    /// These stamps fall wherever the probe finished rather than on a minute, so
    /// the thinning buckets them instead of matching a multiple, as in `metrics`
    /// above. This is the larger half of that response, since a probe reports far
    /// more often than once a minute.
    ///
    /// [`PING_ROWS`] returns rows in time order, so a bucket is complete the
    /// moment the next opens and only one is held at a time -- at most the probes
    /// assigned to the node times the results one bucket spans.
    ///
    /// Returns the buckets and, alongside them, the proportion of the whole
    /// window each probe lost. The latter cannot be recovered from the former:
    /// [`close_bucket`] divides within each bucket and keeps only the quotient,
    /// so averaging those percentages would weight a bucket holding one sample
    /// equally with one holding twelve. The buckets are necessarily unequal --
    /// the window's first and last are partial by construction, and a probe that
    /// starts, stops, loses its node or skips a round produces more. The
    /// denominators are available only here, in the pass that already reads every
    /// row. Probes that lost nothing are omitted, as `loss` is per bucket.
    ///
    /// An hourly window reads [`PING_HOURS`] up to the watermark and
    /// [`PING_ROWS`] after it. Each hourly row enters the fold as its hour's
    /// answers and losses, so the loss figures and the range stay exact and the
    /// median is weighted as [`Tally::median`] describes. The minute rows are
    /// bounded as in [`Db::metrics`].
    pub fn ping_records(
        &self,
        node_id: i64,
        span: Span,
    ) -> Result<(Vec<serde_json::Value>, serde_json::Value)> {
        let mut reader = self.reader();
        // One snapshot for every statement below, as in `metrics`.
        let conn = reader.transaction()?;
        let step = span.step;
        let mut out = Vec::new();
        // Per probe in the bucket being filled.
        let mut open: Vec<(i64, Tally)> = Vec::new();
        // Per probe across the whole window: how many were lost, out of how many.
        // Folded in the same pass rather than queried from SQLite a second time,
        // for the same reason the bucket fold itself is in Rust.
        let mut totals: HashMap<i64, (i64, i64)> = HashMap::new();
        let mut bucket = 0;
        let mut feed = |b: i64, task: i64, sample: Sample| {
            if b != bucket {
                close_bucket(&mut out, &mut open, bucket * step);
                bucket = b;
            }
            let seen = totals.entry(task).or_insert((0, 0));
            seen.0 += sample.lost;
            seen.1 += sample.answered + sample.lost;
            match open.iter_mut().find(|(id, _)| *id == task) {
                Some((_, tally)) => tally.add(sample),
                None => {
                    let mut tally = Tally::default();
                    tally.add(sample);
                    open.push((task, tally));
                }
            }
        };
        // The folded hours first, then the minute rows after them: both come off
        // their keys in time order, and a bucket spanning the watermark takes
        // rows from each.
        let mut minutes_from = span.since;
        if span.hourly {
            let rolled = rolled(&conn)?.unwrap_or(i64::MIN);
            let newest: Option<i64> = conn
                .prepare_cached("SELECT MAX(ts) FROM ping_record WHERE node_id=?1")?
                .query_row([node_id], |r| r.get(0))?;
            minutes_from = minutes_from.max(rolled).max(newest.unwrap_or(0) - DETAIL_DAYS * 86_400);
            let mut stmt = conn.prepare_cached(PING_HOURS)?;
            let mut rows = stmt.query(params![node_id, span.since, step, rolled])?;
            while let Some(r) = rows.next()? {
                let sample = Sample {
                    answered: r.get(2)?,
                    lost: r.get(3)?,
                    median: r.get(4)?,
                    lo: r.get(5)?,
                    hi: r.get(6)?,
                };
                feed(r.get(0)?, r.get(1)?, sample);
            }
        }
        let mut stmt = conn.prepare_cached(PING_ROWS)?;
        let mut rows = stmt.query(params![node_id, minutes_from, step])?;
        while let Some(r) = rows.next()? {
            feed(r.get(0)?, r.get(1)?, Sample::result(r.get(2)?));
        }
        close_bucket(&mut out, &mut open, bucket * step);
        // Probe by probe in the panel's order, each probe's rows still in time
        // order. Themes take their series, colours and legend from the order in
        // which probes first appear; bucket by bucket, that would be whichever
        // probe happened to answer inside the window's partial first bucket.
        let rank: HashMap<i64, usize> = conn
            .prepare_cached("SELECT id FROM ping_task ORDER BY sort, id")?
            .query_map([], |r| r.get(0))?
            .enumerate()
            .map(|(i, id)| id.map(|id| (id, i)))
            .collect::<Result<_, _>>()?;
        // Sorted after releasing the reader, which the next chart request waits
        // on. A probe missing from the rank, which the assignment filter in
        // `PING_ROWS` rules out today, goes last rather than taking the first
        // colour.
        drop(rows);
        drop(stmt);
        drop(conn);
        drop(reader);
        out.sort_by_cached_key(|row| {
            row["task_id"].as_i64().and_then(|id| rank.get(&id).copied()).unwrap_or(usize::MAX)
        });
        // Unrounded: the caller decides how to render it, and rounding here would
        // turn 0.14% into the 0% that denotes no loss at all.
        let loss: serde_json::Map<String, serde_json::Value> = totals
            .into_iter()
            .filter(|(_, (lost, _))| *lost > 0)
            .map(|(task, (lost, samples))| {
                (task.to_string(), serde_json::json!(100.0 * lost as f64 / samples as f64))
            })
            .collect();
        Ok((out, serde_json::Value::Object(loss)))
    }

    // ---- the database file itself ----

    /// The file this connection is open on, empty for `:memory:`.
    pub fn file(&self) -> String {
        main_file(&self.conn())
    }

    /// The retention window used by both `prune` and the data page. Stored as
    /// text by the settings form, so a missing or unparsable value falls back to
    /// the default rather than erroring.
    pub fn retention_days(&self) -> i64 {
        self.get("retention_days")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(DEFAULT_RETENTION_DAYS)
            .clamp(1, MAX_RETENTION_DAYS)
    }

    /// What the panel's data page reads: how much space the file occupies, how
    /// much of that is free pages awaiting a `VACUUM`, and how far back the
    /// history actually reaches.
    ///
    /// `oldest` against `retention` is the one pair here that can indicate a
    /// fault: history older than the window means `prune` has not been running.
    pub fn stats(&self) -> Result<serde_json::Value> {
        // Before acquiring the connection, which for `:memory:` is the writer
        // that `retention_days` acquires as well.
        let retention = self.retention_days();
        if let Ok(conn) = self.conn.try_lock() {
            self.settle(&conn);
        }
        // A read-only connection of its own: the counts scan every row of both
        // tiers of history, which on a cold cache means reading most of the
        // file -- 13 s for 52 MB at 4 MB/s. Through the writer, agent reports
        // would wait out that read; through the charts' readers, so would the
        // public page's history charts.
        let (own, writer);
        let conn: &Connection = if !self.readers.is_empty() {
            let db_path = self.wal_path.strip_suffix("-wal").unwrap_or(&self.wal_path);
            own = read_only(db_path)?;
            &own
        } else {
            writer = self.conn();
            &writer
        };
        let file = main_file(conn);
        let page_size: i64 = conn.query_row("PRAGMA page_size", [], |r| r.get(0))?;
        let free_pages: i64 = conn.query_row("PRAGMA freelist_count", [], |r| r.get(0))?;
        // Across both tiers: history begins at whichever row is earliest, and
        // a minute row can predate the hourly tier while a rollup catches up.
        let oldest = oldest(conn, &["metric_hour", "ping_hour", "metric", "ping_record"])?;
        let mut rows = serde_json::Map::new();
        let mut metric_chunks = 0i64;
        for table in TABLES {
            let n: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
            if table == "metric_chunk" {
                metric_chunks = n;
            }
            rows.insert(table.to_owned(), serde_json::json!(n));
        }
        let tsdb_compact = self.get("tsdb_compact").as_deref() != Some("off");
        Ok(serde_json::json!({
            "path": file,
            "size": bytes_of(&file),
            "wal": bytes_of(&format!("{file}-wal")),
            "free": free_pages * page_size,
            "oldest": oldest,
            // What the panel shows, counted on the hub's clock: from the browser's,
            // a clock eight hours off would shift the span by up to a day.
            "oldest_ago": oldest.map(|t| (Utc::now().timestamp() - t).max(0)),
            "retention": retention,
            "metric_chunks": metric_chunks,
            "tsdb_compact": tsdb_compact,
            "rows": rows,
        }))
    }

    /// Writes a consistent copy of the live database to `dest`, which must not
    /// already exist.
    ///
    /// `VACUUM INTO` is SQLite's own mechanism for this: one statement, a single
    /// read transaction, and a compacted copy with free pages already dropped. It
    /// reads the whole file, so the caller runs it off the runtime -- every other
    /// statement here is sub-millisecond, this one is not.
    pub fn backup_into(&self, dest: &str) -> Result<()> {
        // The copy is the credential store in one portable file: node tokens in
        // the clear, the GitHub secret, the password hash. SQLite would create
        // it under the umask, world-readable at the usual 022 for as long as the
        // copy takes; it writes into an empty file that already exists instead.
        let mut empty = std::fs::OpenOptions::new();
        empty.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut empty, 0o600);
        empty.open(dest)?;
        // A connection of its own. `VACUUM INTO` only reads, and WAL allows it to
        // read a consistent snapshot while the agents continue writing through
        // the first -- exporting is the one heavy operation here that need not
        // block them. Not the charts' reader, which it would hold throughout.
        read_only(&self.file())?.execute("VACUUM INTO ?1", [dest])?;
        Ok(())
    }

    /// Rebuilds the file, reclaiming the pages deleted history left behind.
    /// Returns the bytes recovered.
    ///
    /// SQLite's constraints on `VACUUM`, and why they hold here: it cannot run
    /// inside a transaction or with a live statement on the connection (there is
    /// one connection, and this call owns it); it requires free disk of about
    /// twice the compacted database -- the temporary copy, then the same pages
    /// again in the WAL -- and a failure rolls back leaving the original
    /// untouched; and it can renumber rowids, which nothing here keys on, since
    /// `metric` and `ping_record` are WITHOUT ROWID and every other table
    /// declares its own primary key.
    ///
    /// In WAL mode the rewrite lands in the WAL first, so without the checkpoint
    /// the file on disk grows rather than shrinking.
    pub fn vacuum(&self) -> Result<i64> {
        let conn = self.conn();
        let file = main_file(&conn);
        let before = on_disk(&file);
        conn.execute_batch("VACUUM")?;
        // Best effort: the space is already reclaimed within the database, and a
        // checkpoint that cannot run now does not constitute a failed vacuum.
        let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        Ok((before - on_disk(&file)).max(0))
    }

    /// What a file must satisfy before a single page of it is copied over the
    /// live database. Restore is the one operation here that destroys data, and
    /// the file behind it originates from a disk this hub knows nothing about.
    ///
    /// **Writes to `src`.** The migrations an older backup requires run here, on
    /// the upload, rather than after copying: everything that can fail does so
    /// while the live database is still untouched. The caller owns that file and
    /// deletes it in either case.
    pub fn check_backup(&self, src: &str) -> Result<()> {
        let page_size = self.conn().query_row("PRAGMA page_size", [], |row| row.get(0))?;
        Self::validate_backup(std::path::Path::new(src), &self.keyring, Some(page_size))
    }

    pub fn check_offline_backup(src: &std::path::Path, key: [u8; 32]) -> Result<()> {
        Self::validate_backup(src, &Keyring::from_bytes(key)?, None)
    }

    fn validate_backup(src: &std::path::Path, keyring: &Keyring, target_page_size: Option<i64>) -> Result<()> {
        const NOT_A_BACKUP: &str = "这不是 hub 导出的备份文件";
        // Read-write rather than read-only: a plain copy of a running hub's
        // database is in WAL mode, and SQLite cannot open such a file read-only
        // without its -shm companion.
        let candidate = Connection::open(src)?;
        let health: String = candidate
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .context(crate::Shown(NOT_A_BACKUP.into()))?;
        if health != "ok" {
            info!("uploaded backup fails integrity_check: {health}");
            refuse!("备份文件已损坏，数据库完整性检查没有通过");
        }
        // Pages are copied verbatim, so whatever schema the file carries becomes
        // the schema this hub runs its statements against. A view or trigger
        // where a table belongs would route every subsequent write through
        // externally supplied code.
        let plotted: i64 = candidate.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('view', 'trigger')",
            [],
            |r| r.get(0),
        )?;
        if plotted > 0 {
            refuse!("文件里有视图或触发器，不是 hub 导出的备份");
        }
        // Tables added by later migrations are created by the migration below;
        // their columns are compared with the rest once it has run.
        for table in TABLES.iter().filter(|t| !ADDED_TABLES.contains(t)) {
            let found: i64 = candidate.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                [table],
                |r| r.get(0),
            )?;
            if found == 0 {
                refuse!("{NOT_A_BACKUP}：缺少 {table} 表");
            }
        }
        let version: i64 = candidate.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > SCHEMA_VERSION {
            refuse!("备份来自更新版本的 hub（数据库版本 {version}，这台只认到 {SCHEMA_VERSION}），先升级 hub 再恢复");
        }
        // The online backup API refuses a page size change while the destination
        // is in WAL mode; an explicit message is clearer than SQLITE_READONLY.
        let theirs: i64 = candidate.query_row("PRAGMA page_size", [], |r| r.get(0))?;
        if let Some(ours) = target_page_size.filter(|&ours| ours != theirs) {
            refuse!("备份的页大小是 {theirs} 字节，这台 hub 是 {ours} 字节，无法恢复");
        }
        // Brought up to this build's schema here, on the upload. Run after the
        // copy instead, a failed migration would leave the hub on a database it
        // could not use while reporting a failure to the panel -- the one
        // arrangement in which the restore has failed and the original data is
        // also gone.
        check_encrypted_credentials(&candidate, keyring)?;
        migrate(&candidate, version, keyring)?;
        // The migration lands in a -wal beside a backup taken from a running hub.
        // Checkpointed here so the copy below reads a single file.
        let _ = candidate.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));

        // Table names are not a schema. Pages are copied verbatim, so the columns
        // the file carries become the ones this hub's statements run against, and
        // eight correctly named tables holding the wrong columns pass every gate
        // above while leaving the database unusable.
        //
        // Compared against a database this build creates for itself, so there is
        // no second column list to keep in step with `SCHEMA`. Names are compared
        // as sets rather than as stored DDL: a migrated old backup reaches the
        // same columns through `ALTER TABLE`, whose text never matches a fresh
        // `CREATE TABLE`. Extra columns are ignored.
        let reference = Connection::open_in_memory()?;
        reference.execute_batch(SCHEMA)?;
        let ref_keyring = Keyring::from_bytes([0u8; 32])?;
        migrate(&reference, SCHEMA_VERSION, &ref_keyring)?;
        for table in TABLES {
            let want = columns_of(&reference, table)?;
            let got = columns_of(&candidate, table)?;
            let mut missing: Vec<&str> = want.difference(&got).map(String::as_str).collect();
            if !missing.is_empty() {
                missing.sort_unstable();
                refuse!("{NOT_A_BACKUP}：{table} 表缺少字段 {}", missing.join("、"));
            }
        }
        // Authentication and settings caches must be readable before publishing
        // the snapshot or replacing any live data.
        load_caches(&candidate, keyring)?;
        Ok(())
    }

    /// Copies a checked backup over the live database page by page through
    /// SQLite's online backup API: the destination retains its file, permissions
    /// and journal mode, and a partial failure rolls back rather than leaving
    /// half a database behind.
    ///
    /// Call [`Db::check_backup`] first, as it is what brings `src` to this
    /// build's schema; the copy is then the last step that can fail. Like the
    /// other two, this reads and writes the whole file and belongs off the
    /// runtime.
    ///
    /// The live file's id high marks outlast the copy: an id issued after the
    /// backup was taken may still key the hub's memory -- the offline sweep, the
    /// country lookup -- and an older mark would issue it again.
    pub fn restore_from(&self, src: &str) -> Result<()> {
        let mut conn = self.conn();
        let live = ID_TABLES.map(|table| issued(&conn, table));
        conn.restore(rusqlite::MAIN_DB, src, None::<fn(rusqlite::backup::Progress)>)?;
        for (table, live) in ID_TABLES.into_iter().zip(live) {
            let kept = live.and_then(|live| {
                let id = issued(&conn, table)?.max(live);
                put_setting(&conn, &format!("{table}_id_issued"), &id.to_string())
            });
            if let Err(e) = kept {
                warn!("keeping the {table} id high mark across the restore failed: {e:#}");
            }
        }
        self.reload_caches(&conn)?;
        Ok(())
    }

    // ---- sessions ----

    #[cfg(test)]
    pub fn create_session(&self, token_hash: &str, expires_at: i64) -> Result<()> {
        self.create_user_session(token_hash, expires_at, 0, "admin", "admin", "")
    }

    #[cfg(test)]
    pub fn create_user_session(
        &self,
        token_hash: &str,
        expires_at: i64,
        user_id: i64,
        username: &str,
        role: &str,
        allowed_groups: &str,
    ) -> Result<()> {
        self.conn().execute(
            "INSERT INTO session (token_hash, expires_at, user_id, username, role, allowed_groups, source)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'test')",
            params![token_hash, expires_at, user_id, username, role, allowed_groups],
        )?;
        Ok(())
    }

    pub fn auth_setting(&self, key: &str) -> Result<Option<String>> {
        Ok(setting(&self.auth_reader(), key)?.map(|value| {
            if is_encrypted_setting(key) { self.keyring.open(&value) } else { value }
        }))
    }

    pub fn create_password_session(&self, token_hash: &str, expires_at: i64, expected_hash: &str) -> Result<bool> {
        let conn = self.conn();
        let created = conn.execute(
            "INSERT INTO session (token_hash, expires_at, user_id, username, role, source)
             SELECT ?1, ?2, 0, 'admin', 'admin', 'password'
             WHERE EXISTS (SELECT 1 FROM setting WHERE key = 'admin_password_hash' AND value = ?3)",
            params![token_hash, expires_at, expected_hash],
        )?;
        Ok(created > 0)
    }

    pub fn create_verified_user_session(
        &self,
        token_hash: &str,
        expires_at: i64,
        user_id: i64,
        expected_name: &str,
        expected_hash: &str,
    ) -> Result<Option<SessionMeta>> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let created = tx.execute(
            "INSERT INTO session (token_hash, expires_at, user_id, username, role, allowed_groups, source)
             SELECT ?1, ?2, id, username, role, allowed_groups, 'password'
             FROM panel_user WHERE id = ?3 AND username = ?4 AND password_hash = ?5",
            params![token_hash, expires_at, user_id, expected_name, expected_hash],
        )?;
        let meta = if created > 0 {
            Some(tx.query_row(
                "SELECT expires_at, user_id, username, role, allowed_groups FROM session WHERE token_hash = ?1",
                [token_hash],
                Self::read_session_meta,
            )?)
        } else {
            None
        };
        tx.commit()?;
        Ok(meta)
    }

    pub fn create_sso_session(
        &self,
        token_hash: &str,
        expires_at: i64,
        provider: &str,
        subject: &str,
        expected_epoch: &str,
    ) -> Result<bool> {
        let conn = self.conn();
        let created = conn.execute(
            "INSERT INTO session (token_hash, expires_at, user_id, username, role, source, source_id)
             SELECT ?1, ?2, 0, 'admin', 'admin', ?3, ?4
             WHERE COALESCE((SELECT value FROM setting WHERE key = ?3 || '_session_epoch'), '') = ?5",
            params![token_hash, expires_at, provider, subject, expected_epoch],
        )?;
        Ok(created > 0)
    }

    pub fn create_passkey_session(
        &self,
        token_hash: &str,
        expires_at: i64,
        id: i64,
        public_key: &[u8],
        sign_count: i64,
    ) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let updated = tx.execute(
            "UPDATE passkey SET sign_count = ?2, last_used = ?3
             WHERE id = ?1 AND public_key = ?4 AND ((sign_count = 0 AND ?2 = 0) OR sign_count < ?2)",
            params![id, sign_count, Utc::now().timestamp(), public_key],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO session (token_hash, expires_at, user_id, username, role, source, source_id)
             VALUES (?1, ?2, 0, 'admin', 'admin', 'passkey', ?3)",
            params![token_hash, expires_at, id.to_string()],
        )?;
        tx.commit()?;
        Ok(true)
    }

    fn read_session_meta(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionMeta> {
        Ok(SessionMeta {
            expires_at: row.get(0)?,
            user_id: row.get(1)?,
            username: row.get(2)?,
            role: row.get(3)?,
            allowed_groups: row.get(4)?,
        })
    }

    // SQLite is authoritative, including when the emergency reset runs in a
    // different process. The primary-key lookup does not acquire the writer.
    pub fn session_meta(&self, token_hash: &str) -> Option<SessionMeta> {
        self.auth_reader()
            .prepare_cached(
                "SELECT expires_at, user_id, username, role, allowed_groups
                 FROM session WHERE token_hash = ?1 AND expires_at > ?2 AND source <> ''",
            )
            .ok()?
            .query_row(params![token_hash, Utc::now().timestamp()], Self::read_session_meta)
            .optional()
            .ok()
            .flatten()
    }

    pub fn session_valid(&self, token_hash: &str) -> bool {
        self.session_meta(token_hash).is_some()
    }

    pub fn sessions(&self) -> Result<Vec<(String, i64)>> {
        let conn = self.auth_reader();
        let mut stmt = conn.prepare_cached(
            "SELECT token_hash, expires_at FROM session WHERE expires_at > ?1 AND source <> ''
             ORDER BY expires_at DESC, token_hash",
        )?;
        let rows = stmt.query_map([Utc::now().timestamp()], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn drop_session(&self, token_hash: &str) -> Result<()> {
        self.conn().execute("DELETE FROM session WHERE token_hash=?1", [token_hash])?;
        Ok(())
    }

    /// Replaces the admin password hash and signs every session out, both or
    /// neither: a reset that stored the hash and then failed would report failure
    /// while the old password no longer works.
    pub fn replace_password(&self, hash: &str) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO setting (key, value) VALUES ('admin_password_hash', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [hash],
        )?;
        tx.execute("DELETE FROM session", [])?;
        tx.commit()?;
        drop(conn);
        if let Ok(mut settings) = self.settings.write() {
            settings.insert("admin_password_hash".to_owned(), hash.to_owned());
        }
        Ok(())
    }

    /// Removes expired login sessions.
    pub fn expire_sessions(&self) -> Result<()> {
        let now = Utc::now().timestamp();
        self.conn().execute("DELETE FROM session WHERE expires_at <= ?1", [now])?;
        Ok(())
    }
}

pub type NodeSla = (Option<f64>, Option<[u8; 30]>);

/// Tail grace added after a Hub restart/upgrade before missing per-minute rows
/// count against node SLA. Covers remote agent reconnect backoff + the first
/// partial minute intentionally skipped by `agent_ws::report`.
const HUB_RESTART_GRACE_SECS: i64 = 180;
const HUB_RESTARTS_KEY: &str = "hub_restarts";
const HUB_LAST_STOP_KEY: &str = "hub_last_stop";

fn parse_restart_windows(raw: Option<&str>) -> Vec<(i64, i64)> {
    let Some(raw) = raw else { return Vec::new() };
    let Ok(mut pairs) = serde_json::from_str::<Vec<[i64; 2]>>(raw) else {
        return Vec::new();
    };
    pairs.retain(|p| p[1] > p[0]);
    pairs.sort_unstable_by_key(|p| p[0]);
    let mut merged: Vec<(i64, i64)> = Vec::with_capacity(pairs.len());
    for [s, e] in pairs {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }
    merged
}

impl Db {
    // ---- 30-day SLA, latency matrix & recent ping loss ----

    /// Persists the hub's graceful shutdown timestamp so the next startup can
    /// record the exact downtime window and exempt it from node SLA math.
    pub fn record_hub_stop(&self, stop_ts: i64) -> Result<()> {
        self.set(HUB_LAST_STOP_KEY, &stop_ts.to_string())
    }

    /// Records a Hub restart/upgrade window `[stop_ts, start_ts + HUB_RESTART_GRACE_SECS]`
    /// into `setting(hub_restarts)` (pruned to the last 31 days, capped at 256 entries)
    /// so brief hub upgrades and remote agent reconnections never cause false 99.9x% SLA drops.
    pub fn record_hub_restart(&self, start_ts: i64) -> Result<()> {
        let conn = self.conn();
        let last_stop: Option<i64> = conn
            .query_row("SELECT value FROM setting WHERE key = ?1", [HUB_LAST_STOP_KEY], |r| r.get::<_, String>(0))
            .optional()?
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|&s| s > 0 && s <= start_ts && start_ts - s <= 7 * 86_400);

        // Skip recording on a brand-new empty DB unless a prior stop was recorded.
        if last_stop.is_none() {
            let has_history: bool = conn
                .query_row("SELECT EXISTS(SELECT 1 FROM metric LIMIT 1) OR EXISTS(SELECT 1 FROM metric_hour LIMIT 1)", [], |r| r.get(0))
                .unwrap_or(false);
            if !has_history {
                return Ok(());
            }
        }

        let stop_ts = last_stop.unwrap_or_else(|| start_ts.saturating_sub(60));
        let raw: Option<String> = conn
            .query_row("SELECT value FROM setting WHERE key = ?1", [HUB_RESTARTS_KEY], |r| r.get(0))
            .optional()?;
        let mut windows = parse_restart_windows(raw.as_deref());
        windows.push((stop_ts, start_ts.saturating_add(HUB_RESTART_GRACE_SECS)));

        // Re-merge overlapping intervals and retain the last 31 days (max 256 entries).
        let cutoff = start_ts.saturating_sub(31 * 86_400);
        windows.retain(|&(_, e)| e >= cutoff);
        windows.sort_unstable_by_key(|&(s, _)| s);
        let mut merged: Vec<[i64; 2]> = Vec::with_capacity(windows.len());
        for (s, e) in windows {
            if let Some(last) = merged.last_mut() {
                if s <= last[1] {
                    last[1] = last[1].max(e);
                    continue;
                }
            }
            merged.push([s, e]);
        }
        if merged.len() > 256 {
            let drop_n = merged.len() - 256;
            merged.drain(0..drop_n);
        }
        let encoded = serde_json::to_string(&merged)?;
        conn.execute(
            "INSERT INTO setting (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![HUB_RESTARTS_KEY, encoded],
        )?;
        // Clear `hub_last_stop` so a future crash cannot reuse an old graceful stop timestamp.
        conn.execute("DELETE FROM setting WHERE key = ?1", [HUB_LAST_STOP_KEY])?;
        Ok(())
    }

    /// Computes each node's 30-day online percentage (`0.0..=100.0`, rounded to
    /// two decimals) and 30 daily health bars (`0..=100`, or `255` before the
    /// node existed, oldest to newest) from `metric_hour` and `metric`.
    pub fn sla_summary(&self, now: DateTime<Utc>, hub: &Zone) -> Result<HashMap<i64, NodeSla>> {
        let today = hub.date(now);
        let mut bounds = [0i64; 31];
        for (i, slot) in bounds.iter_mut().enumerate() {
            let delta = i as i64 - 29;
            let day = if delta < 0 {
                today.checked_sub_days(chrono::Days::new((-delta) as u64)).unwrap_or(today)
            } else {
                today.checked_add_days(chrono::Days::new(delta as u64)).unwrap_or(today)
            };
            *slot = hub.instant(day.and_time(NaiveTime::MIN)).timestamp();
        }
        let window_start = bounds[0];
        let now_ts = now.timestamp();

        let mut reader = self.reader();
        let conn = reader.transaction()?;
        let rolled_at = rolled(&conn)?.unwrap_or(i64::MIN);
        let restart_windows = {
            let raw: Option<String> = conn
                .query_row("SELECT value FROM setting WHERE key = ?1", [HUB_RESTARTS_KEY], |r| r.get(0))
                .optional()?;
            parse_restart_windows(raw.as_deref())
        };
        let nodes: Vec<(i64, i64, i64)> = conn
            .prepare_cached("SELECT id, created_at, last_seen FROM node")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;

        let bucket_of = |ts: i64| -> Option<usize> {
            let idx = bounds.partition_point(|&b| b <= ts).checked_sub(1)?;
            (idx < 30).then_some(idx)
        };

        let mut out = HashMap::with_capacity(nodes.len());
        let mut hour_stmt = conn.prepare_cached(
            "SELECT ts, minutes FROM metric_hour WHERE node_id = ?1 AND ts >= ?2 AND ts < ?3",
        )?;
        let mut min_stmt =
            conn.prepare_cached("SELECT ts FROM metric WHERE node_id = ?1 AND ts >= ?2 AND ts <= ?3")?;

        for (node_id, created_at, last_seen) in nodes {
            let mut reported = [0i64; 30];
            let mut first_hour: Option<(i64, i64)> = None;
            let mut first_min: Option<i64> = None;

            if rolled_at > window_start {
                let mut rows = hour_stmt.query(params![node_id, window_start, rolled_at])?;
                while let Some(r) = rows.next()? {
                    let ts: i64 = r.get(0)?;
                    let mins: i64 = r.get(1)?;
                    match first_hour {
                        None => first_hour = Some((ts, mins)),
                        Some((f, _)) if ts < f => first_hour = Some((ts, mins)),
                        _ => {}
                    }
                    if let Some(b) = bucket_of(ts) {
                        reported[b] += mins.max(0);
                    }
                }
            }

            let min_from = window_start.max(rolled_at);
            if min_from <= now_ts {
                let mut rows = min_stmt.query(params![node_id, min_from, now_ts])?;
                while let Some(r) = rows.next()? {
                    let ts: i64 = r.get(0)?;
                    first_min = Some(first_min.map_or(ts, |f| f.min(ts)));
                    if let Some(b) = bucket_of(ts) {
                        reported[b] += 1;
                    }
                }
            }

            if first_hour.is_none() && first_min.is_none() && last_seen <= 0 {
                out.insert(node_id, (None, None));
                continue;
            }

            let effective_start = if created_at > 0 && created_at < window_start {
                window_start
            } else {
                let first_active = if let Some((h_ts, h_mins)) = first_hour {
                    let hour_end = if last_seen > h_ts && last_seen < h_ts + 3_600 {
                        last_seen
                    } else {
                        h_ts + 3_600
                    };
                    (hour_end - h_mins.clamp(1, 60) * 60).max(h_ts)
                } else if let Some(m_ts) = first_min {
                    m_ts
                } else {
                    last_seen
                };
                if created_at > 0 { first_active.max(created_at) } else { first_active }
            };

            let mut bars = [255u8; 30];
            let mut total_ok = 0i64;
            let mut total_expected = 0i64;

            for b in 0..30 {
                let b_start = bounds[b].max(effective_start);
                let b_end = bounds[b + 1].min(now_ts);
                if b_end <= b_start {
                    if reported[b] > 0 {
                        bars[b] = 100;
                        total_ok += 1;
                        total_expected += 1;
                    }
                    continue;
                }
                let raw_expected = ((b_end - b_start) / 60).max(1);
                let exempt_secs: i64 = restart_windows
                    .iter()
                    .map(|&(ws, we)| (we.min(b_end) - ws.max(b_start)).max(0))
                    .sum();
                let exempt_mins = (exempt_secs + 59) / 60;
                let expected = (raw_expected - exempt_mins).max(0);
                if expected == 0 {
                    if reported[b] > 0 {
                        bars[b] = 100;
                        total_ok += 1;
                        total_expected += 1;
                    }
                    continue;
                }
                let ok = reported[b].clamp(0, expected);
                bars[b] = ((ok * 100 + expected / 2) / expected).clamp(0, 100) as u8;
                total_ok += ok;
                total_expected += expected;
            }

            if total_expected == 0 {
                out.insert(node_id, (None, None));
            } else {
                let pct =
                    ((total_ok as f64 * 10_000.0 / total_expected as f64).round() / 100.0).clamp(0.0, 100.0);
                out.insert(node_id, (Some(pct), Some(bars)));
            }
        }
        Ok(out)
    }

    /// Aggregates the cross-node latency matrix over the last `hours` hours.
    /// When `full` is `false` (public audience), only `public == true` nodes and
    /// tasks assigned to them are returned, and `target` is never exposed.
    pub fn latency_matrix(&self, hours: i64, full: bool, now: i64) -> Result<serde_json::Value> {
        self.latency_matrix_filtered(hours, full, now, None)
    }

    pub fn latency_matrix_filtered(
        &self,
        hours: i64,
        full: bool,
        now: i64,
        only_nodes: Option<&HashSet<i64>>,
    ) -> Result<serde_json::Value> {
        let hours = hours.clamp(1, MAX_RETENTION_DAYS * 24);
        let since = now.saturating_sub(hours * 3_600);

        let mut reader = self.reader();
        let conn = reader.transaction()?;
        let rolled_at = rolled(&conn)?.unwrap_or(i64::MIN);

        let node_sql = if full || only_nodes.is_some() {
            "SELECT id, name, country FROM node ORDER BY sort, id"
        } else {
            "SELECT id, name, country FROM node WHERE public != 0 ORDER BY sort, id"
        };
        let mut nodes: Vec<(i64, String, String)> = conn
            .prepare_cached(node_sql)?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;
        if let Some(allowed) = only_nodes {
            nodes.retain(|(id, _, _)| allowed.contains(id));
        }

        let visible_nodes: HashSet<i64> = nodes.iter().map(|(id, _, _)| *id).collect();
        let mut assigned_tasks = HashSet::new();
        {
            let mut stmt = conn.prepare_cached("SELECT task_id, node_id FROM ping_node")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let task_id: i64 = r.get(0)?;
                let node_id: i64 = r.get(1)?;
                if visible_nodes.contains(&node_id) {
                    assigned_tasks.insert(task_id);
                }
            }
        }

        let mut tasks_json = Vec::new();
        let mut visible_tasks = HashSet::new();
        let mut task_jitter: HashMap<i64, Option<i64>> = HashMap::new();
        {
            let mut stmt = conn.prepare_cached(
                "SELECT id, name, kind, last_status, last_cert_days, last_jitter, chain FROM ping_task ORDER BY sort, id",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let id: i64 = r.get(0)?;
                let chain: String = r.get(6)?;
                if chain.trim().starts_with("push:") {
                    continue;
                }
                if !full && !assigned_tasks.contains(&id) {
                    continue;
                }
                let cert_days: Option<i64> = r.get(4)?;
                let last_jitter: Option<i64> = r.get(5)?;
                visible_tasks.insert(id);
                task_jitter.insert(id, last_jitter);
                tasks_json.push(serde_json::json!({
                    "id": id,
                    "name": r.get::<_, String>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "last_status": r.get::<_, Option<i64>>(3)?,
                    "last_cert_days": cert_days,
                    "cert_days": cert_days,
                    "last_jitter": last_jitter,
                }));
            }
        }

        #[derive(Default)]
        struct CellAcc {
            answered: u64,
            lost: u64,
            sum_ms: u64,
            latest_ms: Option<i64>,
            prev_lat: Option<i64>,
            diff_sum: u64,
            diff_count: u64,
            samples: Vec<(i64, u64)>,
        }

        let mut cells_json = Vec::new();
        let mut nodes_json = Vec::with_capacity(nodes.len());
        let mut newest_stmt =
            conn.prepare_cached("SELECT MAX(ts) FROM ping_record WHERE node_id = ?1")?;
        let mut hour_stmt = conn.prepare_cached(
            "SELECT task_id, answered, lost, latency, hi FROM ping_hour
             WHERE node_id = ?1 AND ts >= ?2 AND ts < ?3
               AND task_id IN (SELECT task_id FROM ping_node WHERE node_id = ?1)
             ORDER BY ts",
        )?;
        let mut raw_stmt = conn.prepare_cached(
            "SELECT task_id, latency FROM ping_record
             WHERE node_id = ?1 AND ts >= ?2
               AND task_id IN (SELECT task_id FROM ping_node WHERE node_id = ?1)
             ORDER BY ts",
        )?;

        for (node_id, name, country) in nodes {
            let mut by_task: HashMap<i64, CellAcc> = HashMap::new();
            let raw_from = if hours > DETAIL_DAYS * 24 {
                let newest: Option<i64> = newest_stmt.query_row([node_id], |r| r.get(0))?;
                since.max(rolled_at).max(newest.unwrap_or(0) - DETAIL_DAYS * 86_400)
            } else {
                since
            };

            if raw_from > since {
                let mut rows = hour_stmt.query(params![node_id, since, raw_from])?;
                while let Some(r) = rows.next()? {
                    let task_id: i64 = r.get(0)?;
                    if !visible_tasks.contains(&task_id) {
                        continue;
                    }
                    let answered = r.get::<_, i64>(1)?.max(0) as u64;
                    let lost = r.get::<_, i64>(2)?.max(0) as u64;
                    let median: Option<i64> = r.get(3)?;
                    let hi: Option<i64> = r.get(4)?;
                    let acc = by_task.entry(task_id).or_default();
                    acc.answered += answered;
                    acc.lost += lost;
                    if answered > 0 {
                        if let Some(m) = median {
                            let m_pos = m.max(0) as u64;
                            acc.latest_ms = Some(m);
                            if answered > 1 {
                                if let Some(h) = hi.filter(|&h| h > m) {
                                    acc.samples.push((m, answered - 1));
                                    acc.samples.push((h, 1));
                                    acc.sum_ms = acc
                                        .sum_ms
                                        .saturating_add(m_pos.saturating_mul(answered - 1))
                                        .saturating_add(h.max(0) as u64);
                                } else {
                                    acc.samples.push((m, answered));
                                    acc.sum_ms = acc.sum_ms.saturating_add(m_pos.saturating_mul(answered));
                                }
                            } else {
                                acc.samples.push((m, 1));
                                acc.sum_ms = acc.sum_ms.saturating_add(m_pos);
                            }
                        }
                    }
                }
            }

            let mut rows = raw_stmt.query(params![node_id, raw_from])?;
            while let Some(r) = rows.next()? {
                let task_id: i64 = r.get(0)?;
                if !visible_tasks.contains(&task_id) {
                    continue;
                }
                let latency: i64 = r.get(1)?;
                let acc = by_task.entry(task_id).or_default();
                if latency < 0 {
                    acc.lost += 1;
                } else {
                    acc.answered += 1;
                    acc.latest_ms = Some(latency);
                    acc.sum_ms = acc.sum_ms.saturating_add(latency as u64);
                    if let Some(prev) = acc.prev_lat {
                        acc.diff_sum = acc.diff_sum.saturating_add(latency.abs_diff(prev));
                        acc.diff_count += 1;
                    }
                    acc.prev_lat = Some(latency);
                    acc.samples.push((latency, 1));
                }
            }

            let mut node_cells = serde_json::Map::new();
            let mut task_ids: Vec<i64> = by_task.keys().copied().collect();
            task_ids.sort_unstable();
            for task_id in task_ids {
                let Some(mut acc) = by_task.remove(&task_id) else { continue };
                let total = acc.answered + acc.lost;
                if total == 0 {
                    continue;
                }
                let loss_pct = (acc.lost as f64 * 10_000.0 / total as f64).round() / 100.0;
                let (median_ms, p95_ms, avg_ms, jitter_ms) = if acc.answered == 0 || acc.samples.is_empty() {
                    (None, None, None, None)
                } else {
                    acc.samples.sort_unstable_by_key(|&(lat, _)| lat);
                    let avg = (acc.sum_ms as f64 * 10.0 / acc.answered as f64).round() / 10.0;
                    let jitter = acc
                        .diff_sum
                        .saturating_add(acc.diff_count / 2)
                        .checked_div(acc.diff_count)
                        .map(|v| v as i64)
                        .or_else(|| task_jitter.get(&task_id).copied().flatten());
                    (
                        Some(weighted_median(&acc.samples, acc.answered)),
                        Some(weighted_percentile(&acc.samples, acc.answered, 95)),
                        Some(avg),
                        jitter,
                    )
                };
                node_cells.insert(
                    task_id.to_string(),
                    serde_json::json!({
                        "latest": acc.latest_ms,
                        "avg": avg_ms,
                        "median_ms": median_ms,
                        "p95_ms": p95_ms,
                        "loss": loss_pct,
                        "loss_pct": loss_pct,
                        "samples": total,
                        "jitter": jitter_ms,
                    }),
                );
                cells_json.push(serde_json::json!({
                    "node_id": node_id,
                    "task_id": task_id,
                    "latest": acc.latest_ms,
                    "avg": avg_ms,
                    "median_ms": median_ms,
                    "p95_ms": p95_ms,
                    "loss_pct": loss_pct,
                    "samples": total,
                    "jitter": jitter_ms,
                }));
            }
            nodes_json.push(serde_json::json!({
                "id": node_id,
                "node_id": node_id,
                "name": name,
                "country": country,
                "cells": node_cells,
            }));
        }

        Ok(serde_json::json!({
            "hours": hours,
            "nodes": nodes_json,
            "tasks": tasks_json,
            "cells": cells_json,
        }))
    }

    /// Worst recent probe packet-loss percentage (`0.0..=100.0`) and probe name
    /// for each given `node_id`, evaluated over a recent window scaled to each
    /// probe's interval (`clamp(interval * 3, 180, 900)` seconds).
    pub fn recent_ping_loss(&self, node_ids: &[i64], now: i64) -> Result<HashMap<i64, (String, f64)>> {
        self.recent_ping_loss_window(node_ids, now, 180)
    }

    pub fn recent_ping_loss_window(
        &self,
        node_ids: &[i64],
        now: i64,
        min_window_secs: i64,
    ) -> Result<HashMap<i64, (String, f64)>> {
        if node_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let min_win = min_window_secs.clamp(60, 1_800);
        let max_win = min_win.max(900);
        let mut reader = self.reader();
        let conn = reader.transaction()?;
        let mut tasks_stmt = conn.prepare_cached(
            "SELECT t.id, t.name, t.interval
             FROM ping_task t
             JOIN ping_node pn ON pn.task_id = t.id
             WHERE pn.node_id = ?1",
        )?;
        let mut rec_stmt = conn.prepare_cached(
            "SELECT latency FROM ping_record
             WHERE node_id = ?1 AND ts >= ?2 AND task_id = ?3",
        )?;

        let mut out = HashMap::new();
        for &node_id in node_ids {
            let tasks: Vec<(i64, String, i64)> = tasks_stmt
                .query_map([node_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<_, _>>()?;
            let mut worst: Option<(String, f64)> = None;
            for (task_id, name, interval) in tasks {
                let window = (interval.saturating_mul(3)).clamp(min_win, max_win);
                let since = now.saturating_sub(window);
                let mut rows = rec_stmt.query(params![node_id, since, task_id])?;
                let mut total = 0u64;
                let mut lost = 0u64;
                while let Some(r) = rows.next()? {
                    let lat: i64 = r.get(0)?;
                    total += 1;
                    if lat < 0 {
                        lost += 1;
                    }
                }
                if total == 0 {
                    continue;
                }
                let pct = 100.0 * lost as f64 / total as f64;
                if worst.as_ref().is_none_or(|(_, w)| pct > *w) {
                    worst = Some((name, pct));
                }
            }
            if let Some(entry) = worst {
                out.insert(node_id, entry);
            }
        }
        Ok(out)
    }

    /// Summarizes recent ICMP vs TCP/HTTP probe outcomes per node over each
    /// probe's rolling window (`clamp(interval * 3, 180, 900)` seconds) for
    /// 3-state network blockage diagnosis (`port_blocked`, `ip_blocked`).
    pub fn probe_diag_summary(&self, now: i64) -> Result<HashMap<i64, ProbeDiagSummary>> {
        let mut reader = self.reader();
        let conn = reader.transaction()?;
        let assignments: Vec<(i64, i64, String, i64)> = conn
            .prepare_cached(
                "SELECT pn.node_id, t.id, t.kind, t.interval
                 FROM ping_node pn
                 JOIN ping_task t ON t.id = pn.task_id",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<_, _>>()?;
        if assignments.is_empty() {
            return Ok(HashMap::new());
        }
        let mut rec_stmt = conn.prepare_cached(
            "SELECT latency FROM ping_record
             WHERE node_id = ?1 AND ts >= ?2 AND task_id = ?3",
        )?;
        let mut out: HashMap<i64, ProbeDiagSummary> = HashMap::new();
        for (node_id, task_id, kind, interval) in assignments {
            let window = (interval.saturating_mul(3)).clamp(180, 900);
            let since = now.saturating_sub(window);
            let mut rows = rec_stmt.query(params![node_id, since, task_id])?;
            let mut samples = 0u32;
            let mut answered = 0u32;
            while let Some(r) = rows.next()? {
                let lat: i64 = r.get(0)?;
                samples += 1;
                if lat >= 0 {
                    answered += 1;
                }
            }
            if samples < 2 {
                continue;
            }
            let summary = out.entry(node_id).or_default();
            summary.total += 1;
            if answered == 0 {
                summary.dead += 1;
            }
            if kind == "icmp" {
                if answered > 0 {
                    summary.icmp_ok += 1;
                }
            } else {
                summary.tcp_http_total += 1;
                if answered == 0 {
                    summary.tcp_http_dead += 1;
                }
            }
        }
        Ok(out)
    }

    // ---- named notification channels & WebAuthn passkeys ----

    pub const MAX_NOTIFY_CHANNELS: i64 = 64;
    pub const MAX_PASSKEYS: i64 = 32;

    pub fn notify_channels(&self) -> Result<Vec<NotifyChannelRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, kind, target, secret, groups, events, enabled, created_at
             FROM notify_channel ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            let stored_target: String = r.get(3)?;
            let stored_secret: String = r.get(4)?;
            Ok(NotifyChannelRow {
                id: r.get(0)?,
                name: r.get(1)?,
                kind: r.get(2)?,
                target: self.keyring.open(&stored_target),
                secret: self.keyring.open(&stored_secret),
                groups: r.get(5)?,
                events: r.get(6)?,
                enabled: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn notify_channel(&self, id: i64) -> Result<Option<NotifyChannelRow>> {
        Ok(self
            .conn()
            .prepare_cached(
                "SELECT id, name, kind, target, secret, groups, events, enabled, created_at
                 FROM notify_channel WHERE id = ?1",
            )?
            .query_row([id], |r| {
                let stored_target: String = r.get(3)?;
                let stored_secret: String = r.get(4)?;
                Ok(NotifyChannelRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    target: self.keyring.open(&stored_target),
                    secret: self.keyring.open(&stored_secret),
                    groups: r.get(5)?,
                    events: r.get(6)?,
                    enabled: r.get::<_, i64>(7)? != 0,
                    created_at: r.get(8)?,
                })
            })
            .optional()?)
    }

    pub fn create_notify_channel(&self, input: &NotifyChannelInput) -> Result<i64> {
        let sealed_target = self.keyring.seal(&input.target)?;
        let sealed_secret = self.keyring.seal(&input.secret)?;
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM notify_channel", [], |r| r.get(0))?;
        if count >= Self::MAX_NOTIFY_CHANNELS {
            refuse!("通知通道最多创建 {} 个", Self::MAX_NOTIFY_CHANNELS);
        }
        let id = next_id(&tx, "notify_channel")?;
        tx.execute(
            "INSERT INTO notify_channel (id, name, kind, target, secret, groups, events, enabled, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                id,
                input.name,
                input.kind,
                sealed_target,
                sealed_secret,
                input.groups,
                input.events,
                i64::from(input.enabled),
                Utc::now().timestamp()
            ],
        )?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("notify_channel_id_issued".to_owned(), id.to_string());
        Ok(id)
    }

    pub fn update_notify_channel(&self, id: i64, input: &NotifyChannelInput) -> Result<bool> {
        let sealed_target = self.keyring.seal(&input.target)?;
        let replace_secret = !input.secret.is_empty() || input.clear_secret;
        let sealed_secret = if replace_secret { self.keyring.seal(&input.secret)? } else { String::new() };
        let changed = self.conn().execute(
            "UPDATE notify_channel
             SET name = ?2,
                 kind = ?3,
                 target = ?4,
                 secret = CASE WHEN ?5 THEN ?6 ELSE secret END,
                 groups = ?7,
                 events = ?8,
                 enabled = ?9
             WHERE id = ?1",
            params![
                id,
                input.name,
                input.kind,
                sealed_target,
                replace_secret,
                sealed_secret,
                input.groups,
                input.events,
                i64::from(input.enabled),
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_notify_channel(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM notify_channel WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }

    pub fn has_passkeys(&self) -> bool {
        self.has_passkeys.load(Ordering::Relaxed)
    }

    pub fn passkeys(&self) -> Result<Vec<PasskeyInfo>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, created_at, last_used FROM passkey ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PasskeyInfo { id: r.get(0)?, name: r.get(1)?, created_at: r.get(2)?, last_used: r.get(3)? })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn passkey_cred_ids(&self) -> Result<Vec<String>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached("SELECT cred_id FROM passkey ORDER BY id")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn passkey_by_cred_id(&self, cred_id: &str) -> Result<Option<PasskeyRecord>> {
        Ok(self
            .conn()
            .prepare_cached(
                "SELECT id, name, alg, public_key, sign_count
                 FROM passkey WHERE cred_id = ?1",
            )?
            .query_row([cred_id], |r| {
                Ok(PasskeyRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    alg: r.get(2)?,
                    public_key: r.get(3)?,
                    sign_count: r.get(4)?,
                })
            })
            .optional()?)
    }

    pub fn insert_passkey(
        &self,
        name: &str,
        cred_id: &str,
        alg: i64,
        public_key: &[u8],
        sign_count: i64,
    ) -> Result<i64> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM passkey", [], |r| r.get(0))?;
        if count >= Self::MAX_PASSKEYS {
            refuse!("Passkey 最多绑定 {} 把", Self::MAX_PASSKEYS);
        }
        let id = next_id(&tx, "passkey")?;
        tx.execute(
            "INSERT INTO passkey (id, name, cred_id, alg, public_key, sign_count, created_at, last_used)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0)",
            params![id, name, cred_id, alg, public_key, sign_count, Utc::now().timestamp()],
        )
        .map_err(|e| match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::ConstraintViolation) => {
                anyhow::Error::from(e).context(crate::Shown("这把安全密钥已经绑定过了".to_owned()))
            }
            _ => e.into(),
        })?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("passkey_id_issued".to_owned(), id.to_string());
        self.has_passkeys.store(true, Ordering::Relaxed);
        Ok(id)
    }

    #[cfg(test)]
    fn touch_passkey(&self, id: i64, sign_count: i64, now: i64) -> Result<()> {
        self.conn().execute(
            "UPDATE passkey SET sign_count = ?2, last_used = ?3 WHERE id = ?1",
            params![id, sign_count, now],
        )?;
        Ok(())
    }

    pub fn delete_passkey(&self, id: i64) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let changed = tx.execute("DELETE FROM passkey WHERE id = ?1", [id])?;
        tx.execute(
            "DELETE FROM session WHERE source = 'passkey' AND source_id = ?1",
            [id.to_string()],
        )?;
        let any: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM passkey)", [], |r| r.get(0))?;
        tx.commit()?;
        self.has_passkeys.store(any, Ordering::Relaxed);
        Ok(changed > 0)
    }

    // ---- alert audit log, status pages, incidents & scoped API keys ----

    pub const MAX_ALERT_LOGS: i64 = 500;
    pub const MAX_STATUS_PAGES: i64 = 32;
    pub const MAX_INCIDENTS: i64 = 200;
    pub const MAX_API_KEYS: i64 = 64;

    pub fn insert_alert_log(&self, entry: &AlertLogInput<'_>) -> Result<i64> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO alert_log (created_at, event, node_name, channel_id, channel_name, channel_kind,
                                    title, message, status, http_code, error_msg)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                Utc::now().timestamp(),
                entry.event,
                entry.node_name,
                entry.channel_id,
                entry.channel_name,
                entry.channel_kind,
                entry.title,
                entry.message,
                entry.status,
                entry.http_code,
                entry.error_msg,
            ],
        )?;
        let id = conn.last_insert_rowid();
        conn.execute(
            "DELETE FROM alert_log
             WHERE id NOT IN (SELECT id FROM alert_log ORDER BY id DESC LIMIT ?1)",
            [Self::MAX_ALERT_LOGS],
        )?;
        Ok(id)
    }

    pub fn alert_logs(&self, limit: usize) -> Result<Vec<AlertLogRow>> {
        let cap = limit.clamp(1, Self::MAX_ALERT_LOGS as usize) as i64;
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, created_at, event, node_name, channel_id, channel_name, channel_kind,
                    title, message, status, http_code, error_msg
             FROM alert_log ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map([cap], row_to_alert_log)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn alert_log(&self, id: i64) -> Result<Option<AlertLogRow>> {
        Ok(self
            .conn()
            .prepare_cached(
                "SELECT id, created_at, event, node_name, channel_id, channel_name, channel_kind,
                        title, message, status, http_code, error_msg
                 FROM alert_log WHERE id = ?1",
            )?
            .query_row([id], row_to_alert_log)
            .optional()?)
    }

    pub fn clear_alert_logs(&self) -> Result<()> {
        self.conn().execute("DELETE FROM alert_log", [])?;
        Ok(())
    }

    pub fn status_pages(&self) -> Result<Vec<StatusPageRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, slug, title, subtitle, logo_url, groups, node_ids, show_hardware, show_matrix,
                    custom_domain, created_at
             FROM status_page ORDER BY id",
        )?;
        let rows = stmt.query_map([], row_to_status_page)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn status_page_by_slug(&self, slug: &str) -> Result<Option<StatusPageRow>> {
        Ok(self
            .reader()
            .prepare_cached(
                "SELECT id, slug, title, subtitle, logo_url, groups, node_ids, show_hardware, show_matrix,
                        custom_domain, created_at
                 FROM status_page WHERE slug = ?1",
            )?
            .query_row([slug], row_to_status_page)
            .optional()?)
    }

    pub fn status_page_by_domain(&self, domain: &str) -> Result<Option<StatusPageRow>> {
        let norm = domain.trim().to_ascii_lowercase();
        if norm.is_empty() {
            return Ok(None);
        }
        Ok(self
            .reader()
            .prepare_cached(
                "SELECT id, slug, title, subtitle, logo_url, groups, node_ids, show_hardware, show_matrix,
                        custom_domain, created_at
                 FROM status_page WHERE custom_domain = ?1 LIMIT 1",
            )?
            .query_row([norm], row_to_status_page)
            .optional()?)
    }

    pub fn create_status_page(&self, input: &StatusPageInput) -> Result<i64> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let id = Self::create_status_page_in(&tx, input)?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("status_page_id_issued".to_owned(), id.to_string());
        Ok(id)
    }

    pub(crate) fn create_status_page_in(tx: &rusqlite::Transaction<'_>, input: &StatusPageInput) -> Result<i64> {
        let node_csv = format_id_csv(&input.node_ids);
        let custom_domain = input.custom_domain.trim().to_ascii_lowercase();
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM status_page", [], |r| r.get(0))?;
        if count >= Self::MAX_STATUS_PAGES {
            refuse!("状态页最多创建 {} 个", Self::MAX_STATUS_PAGES);
        }
        if !custom_domain.is_empty() {
            let taken: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM status_page WHERE custom_domain = ?1)",
                [&custom_domain],
                |r| r.get(0),
            )?;
            if taken {
                refuse!("该自定义域名已被其他状态页绑定");
            }
        }
        let id = next_id(tx, "status_page")?;
        tx.execute(
            "INSERT INTO status_page (id, slug, title, subtitle, logo_url, groups, node_ids,
                                      show_hardware, show_matrix, custom_domain, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                id,
                input.slug,
                input.title,
                input.subtitle,
                input.logo_url,
                input.groups,
                node_csv,
                i64::from(input.show_hardware),
                i64::from(input.show_matrix),
                custom_domain,
                Utc::now().timestamp(),
            ],
        )
        .map_err(|e| match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::ConstraintViolation) => {
                anyhow::Error::from(e).context(crate::Shown("该状态页路径 slug 已被占用".to_owned()))
            }
            _ => e.into(),
        })?;
        Ok(id)
    }

    pub fn update_status_page(&self, id: i64, input: &StatusPageInput) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let changed = Self::update_status_page_in(&tx, id, input)?;
        tx.commit()?;
        Ok(changed)
    }

    pub(crate) fn update_status_page_in(tx: &Connection, id: i64, input: &StatusPageInput) -> Result<bool> {
        let node_csv = format_id_csv(&input.node_ids);
        let custom_domain = input.custom_domain.trim().to_ascii_lowercase();
        let previous: Option<String> = tx.query_row(
            "SELECT slug FROM status_page WHERE id = ?1", [id], |r| r.get(0),
        ).optional()?;
        let Some(previous) = previous else { return Ok(false) };
        if !custom_domain.is_empty() {
            let taken: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM status_page WHERE custom_domain = ?1 AND id <> ?2)",
                params![&custom_domain, id],
                |r| r.get(0),
            )?;
            if taken {
                refuse!("该自定义域名已被其他状态页绑定");
            }
        }
        let changed = tx
            .execute(
                "UPDATE status_page
                 SET slug = ?2, title = ?3, subtitle = ?4, logo_url = ?5,
                     groups = ?6, node_ids = ?7, show_hardware = ?8, show_matrix = ?9,
                     custom_domain = ?10
                 WHERE id = ?1",
                params![
                    id,
                    input.slug,
                    input.title,
                    input.subtitle,
                    input.logo_url,
                    input.groups,
                    node_csv,
                    i64::from(input.show_hardware),
                    i64::from(input.show_matrix),
                    custom_domain,
                ],
            )
            .map_err(|e| match e.sqlite_error_code() {
                Some(rusqlite::ErrorCode::ConstraintViolation) => {
                    anyhow::Error::from(e).context(crate::Shown("该状态页路径 slug 已被占用".to_owned()))
                }
                _ => e.into(),
            })?;
        if previous != input.slug {
            Self::delete_status_subscriptions(tx, &previous)?;
        }
        Ok(changed > 0)
    }

    pub fn delete_status_page(&self, id: i64) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let slug: Option<String> = tx.query_row(
            "SELECT slug FROM status_page WHERE id = ?1", [id], |r| r.get(0),
        ).optional()?;
        let Some(slug) = slug else { return Ok(false) };
        Self::delete_status_subscriptions(&tx, &slug)?;
        let changed = tx.execute("DELETE FROM status_page WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(changed > 0)
    }

    fn delete_status_subscriptions(conn: &Connection, slug: &str) -> Result<()> {
        conn.execute("DELETE FROM status_subscriber WHERE page_slug = ?1", [slug])?;
        conn.execute("DELETE FROM webpush_subscription WHERE scope = 'status:' || ?1", [slug])?;
        conn.execute("DELETE FROM webpush_sub WHERE scope = ?1 AND scope <> 'admin'", [slug])?;
        Ok(())
    }

    pub fn incidents(&self) -> Result<Vec<IncidentRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, title, body, severity, status, page_slug, node_ids, created_at, updated_at, resolved_at
             FROM incident ORDER BY created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([], row_to_incident)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Incidents visible on `/` (`slug = None`, returning global active or
    /// recently resolved incidents) or on `/s/{slug}` (`slug = Some(s)`,
    /// returning global + page-specific incident history).
    pub fn public_incidents(&self, slug: Option<&str>, now: i64) -> Result<Vec<IncidentRow>> {
        let conn = self.reader();
        if let Some(s) = slug {
            let mut stmt = conn.prepare_cached(
                "SELECT id, title, body, severity, status, page_slug, node_ids, created_at, updated_at, resolved_at
                 FROM incident
                 WHERE page_slug = '' OR page_slug = ?1
                 ORDER BY created_at DESC, id DESC LIMIT 50",
            )?;
            let rows = stmt.query_map([s], row_to_incident)?;
            Ok(rows.collect::<Result<_, _>>()?)
        } else {
            let cutoff = now.saturating_sub(86_400);
            let mut stmt = conn.prepare_cached(
                "SELECT id, title, body, severity, status, page_slug, node_ids, created_at, updated_at, resolved_at
                 FROM incident
                 WHERE page_slug = '' AND (status <> 'resolved' OR resolved_at >= ?1)
                 ORDER BY created_at DESC, id DESC LIMIT 20",
            )?;
            let rows = stmt.query_map([cutoff], row_to_incident)?;
            Ok(rows.collect::<Result<_, _>>()?)
        }
    }

    pub fn create_incident(&self, input: &IncidentInput) -> Result<i64> {
        let now = Utc::now().timestamp();
        let resolved_at = if input.status == "resolved" { now } else { 0 };
        let node_csv = format_id_csv(&input.node_ids);
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM incident", [], |r| r.get(0))?;
        if count >= Self::MAX_INCIDENTS {
            tx.execute(
                "DELETE FROM incident
                 WHERE id NOT IN (SELECT id FROM incident ORDER BY id DESC LIMIT ?1)",
                [Self::MAX_INCIDENTS - 1],
            )?;
        }
        let id = next_id(&tx, "incident")?;
        tx.execute(
            "INSERT INTO incident (id, title, body, severity, status, page_slug, node_ids,
                                   created_at, updated_at, resolved_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                id,
                input.title,
                input.body,
                input.severity,
                input.status,
                input.page_slug,
                node_csv,
                now,
                now,
                resolved_at,
            ],
        )?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("incident_id_issued".to_owned(), id.to_string());
        Ok(id)
    }

    pub fn update_incident(&self, id: i64, input: &IncidentInput) -> Result<bool> {
        let now = Utc::now().timestamp();
        let node_csv = format_id_csv(&input.node_ids);
        let is_resolved = input.status == "resolved";
        let changed = self.conn().execute(
            "UPDATE incident
             SET title = ?2,
                 body = ?3,
                 severity = ?4,
                 status = ?5,
                 page_slug = ?6,
                 node_ids = ?7,
                 updated_at = ?8,
                 resolved_at = CASE
                     WHEN ?9 AND resolved_at = 0 THEN ?8
                     WHEN NOT ?9 THEN 0
                     ELSE resolved_at
                 END
             WHERE id = ?1",
            params![
                id,
                input.title,
                input.body,
                input.severity,
                input.status,
                input.page_slug,
                node_csv,
                now,
                is_resolved,
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_incident(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM incident WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }

    pub fn api_keys(&self) -> Result<Vec<ApiKeyInfo>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, prefix, scopes, created_at, last_used_at
             FROM api_key ORDER BY id DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(ApiKeyInfo {
                id: r.get(0)?,
                name: r.get(1)?,
                prefix: r.get(2)?,
                scopes: r.get(3)?,
                created_at: r.get(4)?,
                last_used_at: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn create_api_key(&self, name: &str, scopes: &str) -> Result<CreatedApiKey> {
        let raw_bytes = rand::random::<[u8; 24]>();
        let raw_key = format!("lp_{}", hex::encode(raw_bytes));
        let prefix: String = raw_key.chars().take(11).collect();
        let key_hash = sha256_hex(&raw_key);
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM api_key", [], |r| r.get(0))?;
        if count >= Self::MAX_API_KEYS {
            refuse!("API Key 最多创建 {} 个", Self::MAX_API_KEYS);
        }
        let id = next_id(&tx, "api_key")?;
        tx.execute(
            "INSERT INTO api_key (id, name, prefix, key_hash, scopes, created_at, last_used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            params![id, name, &prefix, &key_hash, scopes, Utc::now().timestamp()],
        )?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("api_key_id_issued".to_owned(), id.to_string());
        Ok(CreatedApiKey {
            id,
            name: name.to_owned(),
            prefix,
            scopes: scopes.to_owned(),
            key: raw_key,
        })
    }

    pub fn delete_api_key(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM api_key WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }

    pub fn verify_api_key(&self, raw_key: &str, required_scope: &str) -> Result<bool> {
        if !raw_key.starts_with("lp_") || raw_key.len() < 16 {
            return Ok(false);
        }
        let want = sha256_hex(raw_key);
        let reader = self.reader();
        let mut stmt = reader.prepare_cached(
            "SELECT id, key_hash, scopes, last_used_at FROM api_key WHERE key_hash = ?1",
        )?;
        let found: Option<(i64, String, String, i64)> = stmt
            .query_row([&want], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .optional()?;
        drop(stmt);
        drop(reader);
        let Some((id, stored_hash, scopes, last_used)) = found else {
            return Ok(false);
        };
        if !crate::auth::constant_eq(stored_hash.as_bytes(), want.as_bytes()) {
            return Ok(false);
        }
        let allowed = scopes
            .split(',')
            .map(str::trim)
            .any(|s| s == required_scope || s == "admin" || s == "*");
        if !allowed {
            return Ok(false);
        }
        let now = Utc::now().timestamp();
        if now.saturating_sub(last_used) >= 60 {
            let _ = self.conn().execute(
                "UPDATE api_key SET last_used_at = ?2 WHERE id = ?1",
                params![id, now],
            );
        }
        Ok(true)
    }

    // ---- v5.0: RBAC sub-accounts, domain watches, push monitors, status subscribers, DDNS & WebPush ----

    pub const MAX_PANEL_USERS: i64 = 64;
    pub const MAX_DOMAIN_WATCHES: i64 = 128;
    pub const MAX_PUSH_MONITORS: i64 = 128;
    pub const MAX_STATUS_SUBSCRIBERS_PER_PAGE: i64 = 100;
    pub const MAX_STATUS_SUBSCRIBERS_GLOBAL: i64 = 1000;
    /// Active source quota; unlike the request throttle, this does not expire until a row is removed.
    pub const MAX_STATUS_SUBSCRIBERS_PER_SOURCE: i64 = 5;
    pub const MAX_DDNS_RULES: i64 = 128;
    pub const MAX_WEBPUSH_SUBS: i64 = 500;
    pub const MAX_WEBPUSH_SUBS_PER_SOURCE: i64 = 10;

    pub fn panel_users(&self) -> Result<Vec<PanelUserRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, username, role, allowed_groups, created_at, last_login_at
             FROM panel_user ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PanelUserRow {
                id: r.get(0)?,
                username: r.get(1)?,
                role: r.get(2)?,
                allowed_groups: r.get(3)?,
                created_at: r.get(4)?,
                last_login_at: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn panel_user_by_username(&self, username: &str) -> Result<Option<PanelUserRecord>> {
        let norm = username.trim().to_ascii_lowercase();
        if norm.is_empty() {
            return Ok(None);
        }
        Ok(self
            .reader()
            .prepare_cached(
                "SELECT id, username, password_hash, role, allowed_groups
                 FROM panel_user WHERE username = ?1",
            )?
            .query_row([norm], |r| {
                Ok(PanelUserRecord {
                    id: r.get(0)?,
                    username: r.get(1)?,
                    password_hash: r.get(2)?,
                    role: r.get(3)?,
                    allowed_groups: r.get(4)?,
                })
            })
            .optional()?)
    }

    pub fn create_panel_user(
        &self,
        username: &str,
        password_hash: &str,
        role: &str,
        allowed_groups: &str,
    ) -> Result<i64> {
        let norm = username.trim().to_ascii_lowercase();
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM panel_user", [], |r| r.get(0))?;
        if count >= Self::MAX_PANEL_USERS {
            refuse!("子账号最多创建 {} 个", Self::MAX_PANEL_USERS);
        }
        let id = next_id(&tx, "panel_user")?;
        tx.execute(
            "INSERT INTO panel_user (id, username, password_hash, role, allowed_groups, created_at, last_login_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            params![id, norm, password_hash, role, allowed_groups, Utc::now().timestamp()],
        )
        .map_err(|e| match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::ConstraintViolation) => {
                anyhow::Error::from(e).context(crate::Shown("该用户名已存在".to_owned()))
            }
            _ => e.into(),
        })?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("panel_user_id_issued".to_owned(), id.to_string());
        Ok(id)
    }

    pub fn update_panel_user(&self, id: i64, input: &PanelUserInput) -> Result<bool> {
        let norm = input.username.trim().to_ascii_lowercase();
        let replace_pw = input.password_hash.is_some();
        let pw_val = input.password_hash.as_deref().unwrap_or("");
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let changed = tx
            .execute(
                "UPDATE panel_user
                 SET username = ?2,
                     password_hash = CASE WHEN ?3 THEN ?4 ELSE password_hash END,
                     role = ?5,
                     allowed_groups = ?6
                 WHERE id = ?1",
                params![id, norm, replace_pw, pw_val, input.role, input.allowed_groups],
            )
            .map_err(|e| match e.sqlite_error_code() {
                Some(rusqlite::ErrorCode::ConstraintViolation) => {
                    anyhow::Error::from(e).context(crate::Shown("该用户名已存在".to_owned()))
                }
                _ => e.into(),
            })?;
        if changed == 0 {
            return Ok(false);
        }
        if replace_pw {
            tx.execute("DELETE FROM session WHERE user_id = ?1", [id])?;
        } else {
            tx.execute(
                "UPDATE session SET username = ?2, role = ?3, allowed_groups = ?4 WHERE user_id = ?1",
                params![id, norm, input.role, input.allowed_groups],
            )?;
        }
        tx.commit()?;
        drop(conn);
        Ok(true)
    }

    pub fn touch_panel_user_login(&self, id: i64, now: i64) -> Result<()> {
        self.conn().execute(
            "UPDATE panel_user SET last_login_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
        Ok(())
    }

    pub fn delete_panel_user(&self, id: i64) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM session WHERE user_id = ?1", [id])?;
        let changed = tx.execute("DELETE FROM panel_user WHERE id = ?1", [id])?;
        tx.commit()?;
        drop(conn);
        Ok(changed > 0)
    }

    pub fn domain_watches(&self) -> Result<Vec<DomainWatchRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, domain, port, expect_dns, interval_secs, domain_days, cert_days,
                    chain_ok, dns_ok, resolved_ips, last_error, last_check_at, alert_days, created_at
             FROM domain_watch ORDER BY id",
        )?;
        let rows = stmt.query_map([], row_to_domain_watch)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn domain_watch(&self, id: i64) -> Result<Option<DomainWatchRow>> {
        Ok(self
            .reader()
            .prepare_cached(
                "SELECT id, name, domain, port, expect_dns, interval_secs, domain_days, cert_days,
                        chain_ok, dns_ok, resolved_ips, last_error, last_check_at, alert_days, created_at
                 FROM domain_watch WHERE id = ?1",
            )?
            .query_row([id], row_to_domain_watch)
            .optional()?)
    }

    pub fn create_domain_watch(&self, input: &DomainWatchInput) -> Result<i64> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let id = Self::create_domain_watch_in(&tx, input)?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("domain_watch_id_issued".to_owned(), id.to_string());
        Ok(id)
    }

    pub(crate) fn create_domain_watch_in(tx: &rusqlite::Transaction<'_>, input: &DomainWatchInput) -> Result<i64> {
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM domain_watch", [], |r| r.get(0))?;
        if count >= Self::MAX_DOMAIN_WATCHES {
            refuse!("域名监控最多创建 {} 个", Self::MAX_DOMAIN_WATCHES);
        }
        let id = next_id(tx, "domain_watch")?;
        tx.execute(
            "INSERT INTO domain_watch
               (id, name, domain, port, expect_dns, interval_secs, alert_days, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                input.name,
                input.domain,
                i64::from(input.port),
                input.expect_dns,
                input.interval_secs,
                input.alert_days,
                Utc::now().timestamp(),
            ],
        )?;
        Ok(id)
    }

    pub fn update_domain_watch(&self, id: i64, input: &DomainWatchInput) -> Result<bool> {
        Self::update_domain_watch_in(&self.conn(), id, input)
    }

    pub(crate) fn update_domain_watch_in(tx: &Connection, id: i64, input: &DomainWatchInput) -> Result<bool> {
        let changed = tx.execute(
            "UPDATE domain_watch
             SET domain_days = CASE WHEN domain = ?3 THEN domain_days ELSE NULL END,
                 cert_days = CASE WHEN domain = ?3 AND port = ?4 THEN cert_days ELSE NULL END,
                 last_check_at = CASE WHEN domain = ?3 AND port = ?4 AND expect_dns = ?5 THEN last_check_at ELSE 0 END,
                 name = ?2, domain = ?3, port = ?4, expect_dns = ?5, interval_secs = ?6, alert_days = ?7
             WHERE id = ?1",
            params![
                id,
                input.name,
                input.domain,
                i64::from(input.port),
                input.expect_dns,
                input.interval_secs,
                input.alert_days,
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn save_domain_watch_result(&self, id: i64, res: &DomainWatchCheckResult) -> Result<bool> {
        let changed = self.conn().execute(
            "UPDATE domain_watch
             SET domain_days = COALESCE(?2, domain_days),
                 cert_days = ?3,
                 chain_ok = ?4,
                 dns_ok = ?5,
                 resolved_ips = ?6,
                 last_error = ?7,
                 last_check_at = ?8
             WHERE id = ?1",
            params![
                id,
                res.domain_days,
                res.cert_days,
                i64::from(res.chain_ok),
                i64::from(res.dns_ok),
                res.resolved_ips,
                res.last_error,
                res.checked_at,
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_domain_watch(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM domain_watch WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }

    pub fn push_monitors(&self, reveal_token: bool) -> Result<Vec<PushMonitorRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, token_enc, group_name, interval_secs, grace_secs, last_push_at,
                    last_status, last_ping_ms, last_msg, down_since, notify, created_at,
                    public, node_id, chain, fail_streak, alert_after
             FROM push_monitor ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| row_to_push_monitor(r, &self.keyring, reveal_token))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn push_monitor(&self, id: i64, reveal_token: bool) -> Result<Option<PushMonitorRow>> {
        Ok(self
            .reader()
            .prepare_cached(
                "SELECT id, name, token_enc, group_name, interval_secs, grace_secs, last_push_at,
                        last_status, last_ping_ms, last_msg, down_since, notify, created_at,
                        public, node_id, chain, fail_streak, alert_after
                 FROM push_monitor WHERE id = ?1",
            )?
            .query_row([id], |r| row_to_push_monitor(r, &self.keyring, reveal_token))
            .optional()?)
    }

    pub fn create_push_monitor(&self, input: &PushMonitorInput) -> Result<(i64, String)> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (id, token) = self.create_push_monitor_in(&tx, input)?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("push_monitor_id_issued".to_owned(), id.to_string());
        Ok((id, token))
    }

    pub(crate) fn create_push_monitor_in(
        &self,
        tx: &rusqlite::Transaction<'_>,
        input: &PushMonitorInput,
    ) -> Result<(i64, String)> {
        let raw_bytes = rand::random::<[u8; 20]>();
        let token = format!("pm_{}", hex::encode(raw_bytes));
        let token_hash = sha256_hex(&token);
        let token_enc = self.keyring.seal(&token)?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM push_monitor", [], |r| r.get(0))?;
        if count >= Self::MAX_PUSH_MONITORS {
            refuse!("被动心跳监控最多创建 {} 个", Self::MAX_PUSH_MONITORS);
        }
        let id = next_id(tx, "push_monitor")?;
        tx.execute(
            "INSERT INTO push_monitor
               (id, name, token_hash, token_enc, group_name, interval_secs, grace_secs, notify, created_at,
                public, node_id, chain, alert_after)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                id,
                input.name,
                token_hash,
                token_enc,
                input.group_name,
                input.interval_secs,
                input.grace_secs,
                i64::from(input.notify),
                Utc::now().timestamp(),
                i64::from(input.public),
                input.node_id,
                input.chain,
                input.alert_after.clamp(1, 20),
            ],
        )?;
        Ok((id, token))
    }

    pub fn update_push_monitor(&self, id: i64, input: &PushMonitorInput) -> Result<bool> {
        Self::update_push_monitor_in(&self.conn(), id, input)
    }

    pub(crate) fn update_push_monitor_in(tx: &Connection, id: i64, input: &PushMonitorInput) -> Result<bool> {
        let changed = tx.execute(
            "UPDATE push_monitor
             SET name = ?2, group_name = ?3, interval_secs = ?4, grace_secs = ?5, notify = ?6,
                 public = ?7, node_id = ?8, chain = ?9, alert_after = ?10
             WHERE id = ?1",
            params![
                id,
                input.name,
                input.group_name,
                input.interval_secs,
                input.grace_secs,
                i64::from(input.notify),
                i64::from(input.public),
                input.node_id,
                input.chain,
                input.alert_after.clamp(1, 20),
            ],
        )?;
        Ok(changed > 0)
    }

    /// Records an external push heartbeat for `token`. Returns
    /// `Some((updated_row, previous_down_since, should_alert_fail))` when
    /// matched. `should_alert_fail` is true only on the exact failure that
    /// reaches `alert_after`, preventing flap spam.
    #[cfg(test)]
    pub fn record_push_ping(
        &self,
        token: &str,
        status: &str,
        latency: Option<i64>,
        msg: &str,
        now: i64,
    ) -> Result<Option<(PushMonitorRow, i64, bool)>> {
        self.record_push_ping_with_node(token, status, latency, msg, None, now)
    }

    /// Records a push heartbeat and optionally dynamically rebinds `node_id`
    /// when `node_name` is provided (`"none"` / `"-"` clears the binding; a
    /// matching node name switches the card binding; an unknown name keeps the
    /// existing binding untouched).
    #[cfg(test)]
    pub fn record_push_ping_with_node(
        &self,
        token: &str,
        status: &str,
        latency: Option<i64>,
        msg: &str,
        node_name: Option<&str>,
        now: i64,
    ) -> Result<Option<(PushMonitorRow, i64, bool)>> {
        self.record_push_ping_with_options(token, status, latency, msg, node_name, None, now)
    }

    /// Records a push heartbeat and optionally updates `node_id` and display `name`
    /// (`title`) dynamically so an active-exit monitor can follow whichever route
    /// the edge router is currently using.
    #[allow(clippy::too_many_arguments)]
    pub fn record_push_ping_with_options(
        &self,
        token: &str,
        status: &str,
        latency: Option<i64>,
        msg: &str,
        node_name: Option<&str>,
        title: Option<&str>,
        now: i64,
    ) -> Result<Option<(PushMonitorRow, i64, bool)>> {
        if token.is_empty() || token.len() > 128 {
            return Ok(None);
        }
        let want = sha256_hex(token);
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let found: Option<(PushMonitorRow, String)> = tx
            .prepare_cached(
                "SELECT id, name, token_enc, group_name, interval_secs, grace_secs, last_push_at,
                        last_status, last_ping_ms, last_msg, down_since, notify, created_at,
                        public, node_id, chain, fail_streak, alert_after, token_hash
                 FROM push_monitor WHERE token_hash = ?1",
            )?
            .query_row([&want], |r| {
                let row = row_to_push_monitor(r, &self.keyring, false)?;
                let stored_hash: String = r.get(18)?;
                Ok((row, stored_hash))
            })
            .optional()?;
        let Some((mut row, stored_hash)) = found else {
            return Ok(None);
        };
        if !crate::auth::constant_eq(stored_hash.as_bytes(), want.as_bytes()) {
            return Ok(None);
        }
        let next_node_id = match node_name.map(str::trim).filter(|s| !s.is_empty()) {
            Some(name) if name.eq_ignore_ascii_case("none") || name == "-" => None,
            Some(name) => {
                let matched: Option<i64> = tx
                    .prepare_cached(
                        "SELECT id FROM node WHERE lower(name) = lower(?1) ORDER BY id ASC LIMIT 1",
                    )?
                    .query_row([name], |r| r.get(0))
                    .optional()?;
                matched.or(row.node_id)
            }
            None => row.node_id,
        };
        let next_name = match title.map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => reported_text(t, 80),
            None => row.name.clone(),
        };
        let prev_down = row.down_since;
        let clean_msg = reported_text(msg, 240);
        let threshold = row.alert_after.max(1);
        let (next_fail_streak, next_down, should_alert_fail) = if status == "fail" {
            let streak = row.fail_streak.saturating_add(1);
            let down = if prev_down > 0 {
                prev_down
            } else if streak >= threshold {
                now
            } else {
                0
            };
            (streak, down, prev_down == 0 && down > 0)
        } else {
            (0, 0, false)
        };
        tx.execute(
            "UPDATE push_monitor
             SET last_push_at = ?2, last_status = ?3, last_ping_ms = ?4, last_msg = ?5,
                 down_since = ?6, fail_streak = ?7, node_id = ?8, name = ?9
             WHERE id = ?1",
            params![
                row.id,
                now,
                status,
                latency,
                &clean_msg,
                next_down,
                next_fail_streak,
                next_node_id,
                &next_name,
            ],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO push_sample (monitor_id, ts, ok, ping_ms, msg)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![row.id, now, i64::from(status == "ok"), latency, &clean_msg],
        )?;
        tx.execute(
            "DELETE FROM push_sample WHERE monitor_id = ?1 AND ts < ?2",
            params![row.id, now.saturating_sub(7 * 86_400)],
        )?;
        tx.commit()?;
        row.last_push_at = now;
        row.last_status = status.to_owned();
        row.last_ping_ms = latency;
        row.last_msg = clean_msg;
        row.down_since = next_down;
        row.fail_streak = next_fail_streak;
        row.node_id = next_node_id;
        row.name = next_name;
        Ok(Some((row, prev_down, should_alert_fail)))
    }

    /// Public link-health monitors (`public != 0`) with recent 60-sample bars
    /// and 1h statistics. Never exposes `token` or `push_url`.
    pub fn public_push_monitors(
        &self,
        now: i64,
        full: bool,
        allowed_groups: Option<&SessionMeta>,
    ) -> Result<Vec<serde_json::Value>> {
        let mut reader = self.reader();
        let conn = reader.transaction()?;
        let public_nodes: HashSet<i64> = if full {
            HashSet::new()
        } else {
            conn.prepare_cached("SELECT id FROM node WHERE public != 0")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        let monitors: Vec<PushMonitorRow> = {
            let mut stmt = conn.prepare_cached(
                "SELECT id, name, token_enc, group_name, interval_secs, grace_secs, last_push_at,
                        last_status, last_ping_ms, last_msg, down_since, notify, created_at,
                        public, node_id, chain, fail_streak, alert_after
                 FROM push_monitor
                 WHERE public != 0
                 ORDER BY id",
            )?;
            let rows = stmt.query_map([], |r| row_to_push_monitor(r, &self.keyring, false))?;
            rows.collect::<rusqlite::Result<_>>()?
        };

        let mut recent_stmt = conn.prepare_cached(
            "SELECT ts, ok, ping_ms, msg FROM push_sample
             WHERE monitor_id = ?1
             ORDER BY ts DESC
             LIMIT 60",
        )?;
        let mut hour_stmt = conn.prepare_cached(
            "SELECT ok, ping_ms FROM push_sample
             WHERE monitor_id = ?1 AND ts >= ?2
             ORDER BY ts DESC
             LIMIT 3600",
        )?;
        let since_1h = now.saturating_sub(3_600);

        let mut out = Vec::new();
        for m in monitors {
            if allowed_groups.is_some_and(|meta| !meta.allows_group(&m.group_name)) {
                continue;
            }
            let mut recent: Vec<(i64, bool, Option<i64>, String)> = recent_stmt
                .query_map([m.id], |r| {
                    Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?, r.get(3)?))
                })?
                .collect::<rusqlite::Result<_>>()?;
            recent.reverse();

            let hour_samples: Vec<(bool, Option<i64>)> = hour_stmt
                .query_map(params![m.id, since_1h], |r| Ok((r.get::<_, i64>(0)? != 0, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
            let (fail_rate_1h, avg_ms_1h, p99_ms_1h, _, _) = push_sample_stats(&hour_samples);

            let stale = m.last_push_at > 0
                && now.saturating_sub(m.last_push_at) > m.interval_secs.saturating_add(m.grace_secs);
            let visible_node_id = m.node_id.filter(|nid| full || public_nodes.contains(nid));
            let samples: Vec<serde_json::Value> = recent
                .into_iter()
                .map(|(ts, ok, ping_ms, msg)| {
                    serde_json::json!({
                        "ts": ts,
                        "ok": ok,
                        "ping_ms": ping_ms,
                        "msg": msg,
                    })
                })
                .collect();

            out.push(serde_json::json!({
                "id": m.id,
                "name": m.name,
                "group_name": m.group_name,
                "node_id": visible_node_id,
                "chain": m.chain,
                "interval_secs": m.interval_secs,
                "grace_secs": m.grace_secs,
                "last_push_at": m.last_push_at,
                "last_status": m.last_status,
                "last_ping_ms": m.last_ping_ms,
                "last_msg": m.last_msg,
                "down_since": m.down_since,
                "fail_streak": m.fail_streak,
                "alert_after": m.alert_after,
                "stale": stale,
                "fail_rate_1h": fail_rate_1h,
                "avg_ms_1h": avg_ms_1h,
                "p99_ms_1h": p99_ms_1h,
                "samples": samples,
            }));
        }
        Ok(out)
    }

    /// Time-windowed history and latency/loss statistics for one push monitor.
    /// Returns `None` if missing or private when `allow_private` is `false`.
    /// Never exposes `token` or `push_url`. Caps & downsamples large ranges to
    /// protect memory on constrained hubs.
    pub fn push_monitor_history(
        &self,
        id: i64,
        hours: i64,
        now: i64,
        allow_private: bool,
    ) -> Result<Option<serde_json::Value>> {
        const MAX_RAW_ROWS: i64 = 15_000;
        const MAX_RETURNED_POINTS: usize = 720;

        let hours = hours.clamp(1, 168);
        let since = now.saturating_sub(hours * 3_600);
        let mut reader = self.reader();
        let conn = reader.transaction()?;
        let monitor: Option<PushMonitorRow> = conn
            .prepare_cached(
                "SELECT id, name, token_enc, group_name, interval_secs, grace_secs, last_push_at,
                        last_status, last_ping_ms, last_msg, down_since, notify, created_at,
                        public, node_id, chain, fail_streak, alert_after
                 FROM push_monitor WHERE id = ?1",
            )?
            .query_row([id], |r| row_to_push_monitor(r, &self.keyring, false))
            .optional()?;
        let Some(m) = monitor else {
            return Ok(None);
        };
        if !allow_private && !m.public {
            return Ok(None);
        }
        let mut rows: Vec<(i64, bool, Option<i64>, String)> = conn
            .prepare_cached(
                "SELECT ts, ok, ping_ms, msg FROM push_sample
                 WHERE monitor_id = ?1 AND ts >= ?2
                 ORDER BY ts DESC
                 LIMIT ?3",
            )?
            .query_map(params![id, since, MAX_RAW_ROWS], |r| {
                Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?, r.get(3)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        rows.reverse();

        let stat_pairs: Vec<(bool, Option<i64>)> = rows.iter().map(|&(_, ok, ms, _)| (ok, ms)).collect();
        let (fail_rate, avg_ms, p99_ms, min_ms, max_ms) = push_sample_stats(&stat_pairs);
        let latest_ms = rows
            .iter()
            .rev()
            .find_map(|&(_, ok, ms, _)| if ok { ms.filter(|&v| v >= 0) } else { None });
        let count = rows.len();

        // Downsample cleanly when raw samples exceed MAX_RETURNED_POINTS, preserving failure points.
        let plotted: Vec<(i64, bool, Option<i64>, String)> = if rows.len() <= MAX_RETURNED_POINTS {
            rows
        } else {
            let chunk_size = rows.len().div_ceil(MAX_RETURNED_POINTS).max(1);
            rows.chunks(chunk_size)
                .filter_map(|chunk| {
                    if let Some(fail_pt) = chunk.iter().find(|p| !p.1) {
                        return Some(fail_pt.clone());
                    }
                    let last = chunk.last()?;
                    let mut sum = 0i64;
                    let mut n = 0i64;
                    for p in chunk {
                        if let Some(v) = p.2.filter(|&v| v >= 0) {
                            sum = sum.saturating_add(v);
                            n += 1;
                        }
                    }
                    let avg = (n > 0).then_some(sum / n);
                    Some((last.0, true, avg, last.3.clone()))
                })
                .collect()
        };

        let samples_json: Vec<serde_json::Value> = plotted
            .into_iter()
            .map(|(ts, ok, ping_ms, msg)| {
                serde_json::json!({
                    "ts": ts,
                    "ok": ok,
                    "ping_ms": ping_ms,
                    "msg": msg,
                })
            })
            .collect();
        let stale = m.last_push_at > 0
            && now.saturating_sub(m.last_push_at) > m.interval_secs.saturating_add(m.grace_secs);
        let visible_node_id = if allow_private {
            m.node_id
        } else {
            m.node_id.filter(|&nid| {
                conn.prepare_cached("SELECT public FROM node WHERE id = ?1")
                    .ok()
                    .and_then(|mut s| s.query_row([nid], |r| r.get::<_, i64>(0)).optional().ok())
                    .flatten()
                    .is_some_and(|p| p != 0)
            })
        };

        Ok(Some(serde_json::json!({
            "monitor": {
                "id": m.id,
                "name": m.name,
                "group_name": m.group_name,
                "node_id": visible_node_id,
                "chain": m.chain,
                "public": m.public,
                "interval_secs": m.interval_secs,
                "grace_secs": m.grace_secs,
                "last_push_at": m.last_push_at,
                "last_status": m.last_status,
                "last_ping_ms": m.last_ping_ms,
                "last_msg": m.last_msg,
                "down_since": m.down_since,
                "fail_streak": m.fail_streak,
                "alert_after": m.alert_after,
                "stale": stale,
            },
            "hours": hours,
            "stats": {
                "count": count,
                "latest_ms": latest_ms,
                "avg_ms": avg_ms,
                "p99_ms": p99_ms,
                "min_ms": min_ms,
                "max_ms": max_ms,
                "fail_rate": fail_rate,
            },
            "samples": samples_json,
        })))
    }

    /// Optimistically marks a push monitor down only when its `last_push_at` has
    /// not advanced since the sweep read it and `down_since` is still 0.
    pub fn set_push_monitor_down(
        &self,
        id: i64,
        expected_last_push_at: i64,
        down_since: i64,
        status: &str,
    ) -> Result<bool> {
        let changed = self.conn().execute(
            "UPDATE push_monitor
             SET down_since = ?3, last_status = ?4
             WHERE id = ?1 AND last_push_at = ?2 AND down_since = 0",
            params![id, expected_last_push_at, down_since, status],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_push_monitor(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM push_monitor WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }

    pub fn status_subscribers(&self, page_slug: Option<&str>) -> Result<Vec<StatusSubscriberRow>> {
        let conn = self.reader();
        if let Some(slug) = page_slug {
            let mut stmt = conn.prepare_cached(
                "SELECT id, page_slug, kind, target_enc, target_mask, created_at
                 FROM status_subscriber WHERE page_slug = ?1 OR page_slug = '' ORDER BY id DESC",
            )?;
            let rows = stmt.query_map([slug], |r| {
                let enc: String = r.get(3)?;
                Ok(StatusSubscriberRow {
                    id: r.get(0)?,
                    page_slug: r.get(1)?,
                    kind: r.get(2)?,
                    target: self.keyring.open(&enc),
                    target_mask: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT id, page_slug, kind, target_enc, target_mask, created_at
                 FROM status_subscriber ORDER BY id DESC",
            )?;
            let rows = stmt.query_map([], |r| {
                let enc: String = r.get(3)?;
                Ok(StatusSubscriberRow {
                    id: r.get(0)?,
                    page_slug: r.get(1)?,
                    kind: r.get(2)?,
                    target: self.keyring.open(&enc),
                    target_mask: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        }
    }

    fn client_source_hash(&self, domain: &str, source: IpAddr) -> String {
        // Use a /64 bucket for IPv6 and a keyed digest so SQLite never stores raw client addresses.
        let bucket = match source.to_canonical() {
            IpAddr::V4(ip) => ip.to_string(),
            IpAddr::V6(ip) => Ipv6Addr::from(u128::from(ip) & (!0u128 << 64)).to_string(),
        };
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.keyring.raw_bytes());
        hex::encode(hmac::sign(&key, format!("{domain}:{bucket}").as_bytes()).as_ref())
    }

    #[cfg(test)]
    pub fn create_status_subscriber(&self, page_slug: &str, kind: &str, target: &str) -> Result<i64> {
        self.create_status_subscriber_with_source(page_slug, kind, target, "")
    }

    pub(crate) fn create_status_subscriber_from_client(
        &self,
        page_slug: &str,
        kind: &str,
        target: &str,
        source: IpAddr,
    ) -> Result<i64> {
        let source_hash = self.client_source_hash("status-subscriber-source-v1", source);
        self.create_status_subscriber_with_source(page_slug, kind, target, &source_hash)
    }

    fn create_status_subscriber_with_source(
        &self,
        page_slug: &str,
        kind: &str,
        target: &str,
        source_hash: &str,
    ) -> Result<i64> {
        let sealed = self.keyring.seal(target)?;
        let target_mask = mask_subscriber_target(target);
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let mut cross_source_duplicate = None;
        {
            let mut stmt = tx.prepare(
                "SELECT id, target_enc, source_hash FROM status_subscriber WHERE page_slug = ?1 AND kind = ?2",
            )?;
            let mut rows = stmt.query(params![page_slug, kind])?;
            while let Some(r) = rows.next()? {
                let existing_id: i64 = r.get(0)?;
                let enc: String = r.get(1)?;
                let existing_source: String = r.get(2)?;
                if self.keyring.open(&enc) == target {
                    if existing_source == source_hash {
                        return Ok(existing_id);
                    }
                    cross_source_duplicate = Some(existing_id);
                    break;
                }
            }
        }
        if !source_hash.is_empty() {
            let source_count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM status_subscriber WHERE source_hash = ?1",
                [source_hash],
                |r| r.get(0),
            )?;
            if source_count >= Self::MAX_STATUS_SUBSCRIBERS_PER_SOURCE {
                refuse!("该来源的状态页订阅数量已达上限");
            }
        }
        if let Some(existing_id) = cross_source_duplicate {
            return Ok(existing_id);
        }
        let page_count: i64 =
            tx.query_row("SELECT COUNT(*) FROM status_subscriber WHERE page_slug = ?1", [page_slug], |r| r.get(0))?;
        if page_count >= Self::MAX_STATUS_SUBSCRIBERS_PER_PAGE {
            refuse!("单个状态页订阅数量已达上限");
        }
        let total_count: i64 =
            tx.query_row("SELECT COUNT(*) FROM status_subscriber", [], |r| r.get(0))?;
        if total_count >= Self::MAX_STATUS_SUBSCRIBERS_GLOBAL {
            refuse!("全局状态页订阅数量已达上限");
        }
        let id = next_id(&tx, "status_subscriber")?;
        tx.execute(
            "INSERT INTO status_subscriber (id, page_slug, kind, target_enc, target_mask, source_hash, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, page_slug, kind, sealed, target_mask, source_hash, Utc::now().timestamp()],
        )?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("status_subscriber_id_issued".to_owned(), id.to_string());
        Ok(id)
    }

    pub fn delete_status_subscriber(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM status_subscriber WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }

    pub fn ddns_rules(&self) -> Result<Vec<DdnsRuleRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, node_id, provider, zone_id, record_name, token_enc, ip_mode,
                    last_ip, last_sync_at, last_error, enabled, created_at
             FROM ddns_rule ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| row_to_ddns_rule(r, &self.keyring))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn ddns_rules_for_node(&self, node_id: i64) -> Result<Vec<DdnsRuleRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, node_id, provider, zone_id, record_name, token_enc, ip_mode,
                    last_ip, last_sync_at, last_error, enabled, created_at
             FROM ddns_rule WHERE node_id = ?1 AND enabled <> 0 ORDER BY id",
        )?;
        let rows = stmt.query_map([node_id], |r| row_to_ddns_rule(r, &self.keyring))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn ddns_rule(&self, id: i64) -> Result<Option<DdnsRuleRow>> {
        Ok(self
            .reader()
            .prepare_cached(
                "SELECT id, node_id, provider, zone_id, record_name, token_enc, ip_mode,
                        last_ip, last_sync_at, last_error, enabled, created_at
                 FROM ddns_rule WHERE id = ?1",
            )?
            .query_row([id], |r| row_to_ddns_rule(r, &self.keyring))
            .optional()?)
    }

    pub fn create_ddns_rule(&self, input: &DdnsRuleInput) -> Result<i64> {
        let sealed = self.keyring.seal(&input.token)?;
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM ddns_rule", [], |r| r.get(0))?;
        if count >= Self::MAX_DDNS_RULES {
            refuse!("DDNS 规则最多创建 {} 条", Self::MAX_DDNS_RULES);
        }
        let id = next_id(&tx, "ddns_rule")?;
        tx.execute(
            "INSERT INTO ddns_rule
               (id, node_id, provider, zone_id, record_name, token_enc, ip_mode, enabled, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                id,
                input.node_id,
                input.provider,
                input.zone_id,
                input.record_name,
                sealed,
                input.ip_mode,
                i64::from(input.enabled),
                Utc::now().timestamp(),
            ],
        )
        .map_err(|e| match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::ConstraintViolation) => {
                anyhow::Error::from(e).context(crate::Shown("绑定的节点不存在".to_owned()))
            }
            _ => e.into(),
        })?;
        tx.commit()?;
        self.settings
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert("ddns_rule_id_issued".to_owned(), id.to_string());
        Ok(id)
    }

    pub fn update_ddns_rule(&self, id: i64, input: &DdnsRuleInput) -> Result<bool> {
        let replace_tok = !input.token.is_empty();
        let sealed = if replace_tok { self.keyring.seal(&input.token)? } else { String::new() };
        let changed = self
            .conn()
            .execute(
                "UPDATE ddns_rule
                 SET node_id = ?2,
                     provider = ?3,
                     zone_id = ?4,
                     record_name = ?5,
                     token_enc = CASE WHEN ?6 THEN ?7 ELSE token_enc END,
                     ip_mode = ?8,
                     enabled = ?9
                 WHERE id = ?1",
                params![
                    id,
                    input.node_id,
                    input.provider,
                    input.zone_id,
                    input.record_name,
                    replace_tok,
                    sealed,
                    input.ip_mode,
                    i64::from(input.enabled),
                ],
            )
            .map_err(|e| match e.sqlite_error_code() {
                Some(rusqlite::ErrorCode::ConstraintViolation) => {
                    anyhow::Error::from(e).context(crate::Shown("绑定的节点不存在".to_owned()))
                }
                _ => e.into(),
            })?;
        Ok(changed > 0)
    }

    pub fn save_ddns_sync_result(&self, id: i64, ip: &str, synced_at: i64, error: &str) -> Result<()> {
        self.conn().execute(
            "UPDATE ddns_rule
             SET last_ip = CASE WHEN ?2 <> '' THEN ?2 ELSE last_ip END,
                 last_sync_at = ?3,
                 last_error = ?4
             WHERE id = ?1",
            params![id, ip, synced_at, error],
        )?;
        Ok(())
    }

    pub fn delete_ddns_rule(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM ddns_rule WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }

    pub fn webpush_subs(&self, scope: &str) -> Result<Vec<WebPushSubRow>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT id, scope, endpoint, p256dh, auth, created_at
             FROM webpush_subscription w WHERE scope = ?1
               AND (?1 <> 'admin' OR EXISTS (
                   SELECT 1 FROM session s WHERE s.token_hash = w.admin_session
                     AND s.role = 'admin' AND s.expires_at > ?2 AND s.source <> ''
               )) ORDER BY id",
        )?;
        let rows = stmt.query_map(params![scope, Utc::now().timestamp()], |r| {
            let p256dh_enc: String = r.get(3)?;
            let auth_enc: String = r.get(4)?;
            Ok(WebPushSubRow {
                id: r.get(0)?,
                scope: r.get(1)?,
                endpoint: r.get(2)?,
                p256dh: self.keyring.open(&p256dh_enc),
                auth: self.keyring.open(&auth_enc),
                created_at: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn upsert_webpush_sub(
        &self,
        scope: &str,
        endpoint: &str,
        p256dh: &str,
        auth: &str,
        session: Option<&str>,
    ) -> Result<i64> {
        self.upsert_webpush_sub_with_source(scope, endpoint, p256dh, auth, session, "")
    }

    pub(crate) fn upsert_webpush_sub_from_client(
        &self,
        scope: &str,
        endpoint: &str,
        p256dh: &str,
        auth: &str,
        source: IpAddr,
    ) -> Result<i64> {
        let source_hash = self.client_source_hash("webpush-subscription-source-v1", source);
        self.upsert_webpush_sub_with_source(scope, endpoint, p256dh, auth, None, &source_hash)
    }

    fn upsert_webpush_sub_with_source(
        &self,
        scope: &str,
        endpoint: &str,
        p256dh: &str,
        auth: &str,
        session: Option<&str>,
        source_hash: &str,
    ) -> Result<i64> {
        let p256dh_enc = self.keyring.seal(p256dh)?;
        let auth_enc = self.keyring.seal(auth)?;
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let now = Utc::now().timestamp();
        let is_admin = scope == "admin";
        if !is_admin {
            let Some(slug) = scope.strip_prefix("status:") else { refuse!("状态页不存在") };
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM status_page WHERE slug = ?1)", [slug], |r| r.get(0),
            )?;
            if !exists {
                refuse!("状态页不存在");
            }
        }
        let owner = session.filter(|_| is_admin).unwrap_or_default();
        if is_admin && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM session WHERE token_hash = ?1 AND expires_at > ?2
                AND role = 'admin' AND source <> '')",
            params![owner, now],
            |r| r.get::<_, bool>(0),
        )? {
            refuse!("订阅管理端告警需要管理员会话");
        }
        tx.execute(
            "DELETE FROM webpush_subscription WHERE scope = 'admin' AND NOT EXISTS (
                 SELECT 1 FROM session s WHERE s.token_hash = admin_session
                   AND s.role = 'admin' AND s.expires_at > ?1 AND s.source <> ''
             )",
            [now],
        )?;
        if let Some((id, stored_auth)) = tx
            .query_row(
                "SELECT id, auth FROM webpush_subscription WHERE scope = ?1 AND endpoint = ?2",
                params![scope, endpoint],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            if !crate::auth::constant_eq(self.keyring.open(&stored_auth).as_bytes(), auth.as_bytes()) {
                refuse!("订阅密钥与现有端点不符");
            }
            tx.execute(
                "UPDATE webpush_subscription SET p256dh = ?2, auth = ?3, admin_session = ?4 WHERE id = ?1",
                params![id, p256dh_enc, auth_enc, owner],
            )?;
            tx.commit()?;
            return Ok(id);
        }
        if !is_admin && !source_hash.is_empty() {
            let source_count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM webpush_subscription WHERE scope <> 'admin' AND source_hash = ?1",
                [source_hash],
                |r| r.get(0),
            )?;
            if source_count >= Self::MAX_WEBPUSH_SUBS_PER_SOURCE {
                refuse!("该来源的 Web Push 订阅数量已达上限");
            }
        }
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM webpush_subscription WHERE (scope = 'admin') = ?1",
            [is_admin],
            |r| r.get(0),
        )?;
        let scope_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM webpush_subscription WHERE scope = ?1",
            [scope],
            |r| r.get(0),
        )?;
        let total_cap = if is_admin { 32 } else { Self::MAX_WEBPUSH_SUBS };
        let scope_cap = if is_admin { total_cap } else { 100 };
        if count >= total_cap || scope_count >= scope_cap {
            refuse!("该范围的 Web Push 订阅数量已达上限");
        }
        let id = next_id(&tx, "webpush_subscription")?;
        let stored_source = if is_admin { "" } else { source_hash };
        tx.execute(
            "INSERT INTO webpush_subscription (id, scope, endpoint, p256dh, auth, admin_session, source_hash, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, scope, endpoint, p256dh_enc, auth_enc, owner, stored_source, now],
        )?;
        tx.commit()?;
        Ok(id)
    }

    pub fn webpush_delivery_allowed(&self, id: i64) -> Result<bool> {
        Ok(self.reader().query_row(
            "SELECT EXISTS(
               SELECT 1 FROM webpush_subscription w WHERE w.id = ?1 AND (
                   (w.scope LIKE 'status:%' AND EXISTS (SELECT 1 FROM status_page WHERE slug = substr(w.scope, 8)))
                   OR (w.scope = 'admin' AND EXISTS (
                       SELECT 1 FROM session s WHERE s.token_hash = w.admin_session
                         AND s.role = 'admin' AND s.expires_at > ?2 AND s.source <> ''
                   ))
               )
             )",
            params![id, Utc::now().timestamp()],
            |r| r.get(0),
        )?)
    }

    pub fn webpush_subscription_active(
        &self,
        scope: &str,
        endpoint: &str,
        session: Option<&str>,
        current_auth: &str,
    ) -> Result<bool> {
        let auth: Option<String> = self.reader().query_row(
            "SELECT auth FROM webpush_subscription
             WHERE scope = ?1 AND endpoint = ?2 AND (?1 <> 'admin' OR admin_session = ?3)",
            params![scope, endpoint, session.unwrap_or_default()],
            |r| r.get(0),
        ).optional()?;
        Ok(auth.is_some_and(|a| crate::auth::constant_eq(self.keyring.open(&a).as_bytes(), current_auth.as_bytes())))
    }

    pub fn unsubscribe_webpush(
        &self,
        scope: &str,
        endpoint: &str,
        session: Option<&str>,
        current_auth: &str,
    ) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let row = tx.query_row(
            "SELECT id, auth FROM webpush_subscription
             WHERE scope = ?1 AND endpoint = ?2 AND (?1 <> 'admin' OR admin_session = ?3)",
            params![scope, endpoint, session.unwrap_or_default()],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        ).optional()?;
        if let Some((id, stored)) = row {
            if crate::auth::constant_eq(self.keyring.open(&stored).as_bytes(), current_auth.as_bytes()) {
                tx.execute("DELETE FROM webpush_subscription WHERE id = ?1", [id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn delete_webpush_sub(&self, id: i64) -> Result<bool> {
        let changed = self.conn().execute("DELETE FROM webpush_subscription WHERE id = ?1", [id])?;
        Ok(changed > 0)
    }
}

fn parse_id_csv(csv: &str) -> Vec<i64> {
    let mut out = Vec::new();
    for part in csv.split(',') {
        if let Ok(id) = part.trim().parse::<i64>() {
            if id > 0 && !out.contains(&id) {
                out.push(id);
            }
        }
    }
    out
}

fn format_id_csv(ids: &[i64]) -> String {
    let mut seen = Vec::new();
    for &id in ids {
        if id > 0 && !seen.contains(&id) {
            seen.push(id);
        }
    }
    seen.iter().map(i64::to_string).collect::<Vec<_>>().join(",")
}

fn row_to_alert_log(r: &rusqlite::Row<'_>) -> rusqlite::Result<AlertLogRow> {
    Ok(AlertLogRow {
        id: r.get(0)?,
        created_at: r.get(1)?,
        event: r.get(2)?,
        node_name: r.get(3)?,
        channel_id: r.get(4)?,
        channel_name: r.get(5)?,
        channel_kind: r.get(6)?,
        title: r.get(7)?,
        message: r.get(8)?,
        status: r.get(9)?,
        http_code: r.get(10)?,
        error_msg: r.get(11)?,
    })
}

fn row_to_status_page(r: &rusqlite::Row<'_>) -> rusqlite::Result<StatusPageRow> {
    let node_csv: String = r.get(6)?;
    Ok(StatusPageRow {
        id: r.get(0)?,
        slug: r.get(1)?,
        title: r.get(2)?,
        subtitle: r.get(3)?,
        logo_url: r.get(4)?,
        groups: r.get(5)?,
        node_ids: parse_id_csv(&node_csv),
        show_hardware: r.get::<_, i64>(7)? != 0,
        show_matrix: r.get::<_, i64>(8)? != 0,
        custom_domain: r.get(9)?,
        created_at: r.get(10)?,
    })
}

fn mask_subscriber_target(target: &str) -> String {
    if let Ok(url) = reqwest::Url::parse(target.trim()) {
        let host = url.host_str().unwrap_or("webhook");
        let path_head: String = url.path().chars().take(18).collect();
        return format!("{}://{}{}…••••", url.scheme(), host, path_head);
    }
    let head: String = target.trim().chars().take(16).collect();
    format!("{head}…••••")
}

fn row_to_domain_watch(r: &rusqlite::Row<'_>) -> rusqlite::Result<DomainWatchRow> {
    Ok(DomainWatchRow {
        id: r.get(0)?,
        name: r.get(1)?,
        domain: r.get(2)?,
        port: r.get::<_, i64>(3)?.clamp(1, 65535) as u16,
        expect_dns: r.get(4)?,
        interval_secs: r.get(5)?,
        domain_days: r.get(6)?,
        cert_days: r.get(7)?,
        chain_ok: r.get::<_, Option<i64>>(8)?.map(|v| v != 0),
        dns_ok: r.get::<_, Option<i64>>(9)?.map(|v| v != 0),
        resolved_ips: r.get(10)?,
        last_error: r.get(11)?,
        last_check_at: r.get(12)?,
        alert_days: r.get(13)?,
        created_at: r.get(14)?,
    })
}

fn nearest_rank_percentile(sorted: &[i64], pct: usize) -> i64 {
    let n = sorted.len();
    if n == 0 {
        return 0;
    }
    let rank = n.saturating_mul(pct).div_ceil(100);
    let idx = rank.saturating_sub(1).min(n - 1);
    sorted[idx]
}

fn push_sample_stats(
    samples: &[(bool, Option<i64>)],
) -> (f64, Option<f64>, Option<i64>, Option<i64>, Option<i64>) {
    let total = samples.len();
    let failed = samples.iter().filter(|(ok, _)| !*ok).count();
    let fail_rate = if total == 0 {
        0.0
    } else {
        (failed as f64 * 1000.0 / total as f64).round() / 10.0
    };
    let mut valid_ms: Vec<i64> = samples
        .iter()
        .filter_map(|&(ok, ms)| if ok { ms.filter(|&v| v >= 0) } else { None })
        .collect();
    if valid_ms.is_empty() {
        return (fail_rate, None, None, None, None);
    }
    valid_ms.sort_unstable();
    let sum: i64 = valid_ms.iter().copied().fold(0i64, i64::saturating_add);
    let avg = (sum as f64 * 10.0 / valid_ms.len() as f64).round() / 10.0;
    let p99 = nearest_rank_percentile(&valid_ms, 99);
    let min = valid_ms.first().copied();
    let max = valid_ms.last().copied();
    (fail_rate, Some(avg), Some(p99), min, max)
}

fn row_to_push_monitor(
    r: &rusqlite::Row<'_>,
    keyring: &Keyring,
    reveal_token: bool,
) -> rusqlite::Result<PushMonitorRow> {
    let token_enc: String = r.get(2)?;
    let token = if reveal_token { keyring.open(&token_enc) } else { String::new() };
    let push_url = if token.is_empty() {
        String::new()
    } else {
        format!("/api/push/{token}")
    };
    Ok(PushMonitorRow {
        id: r.get(0)?,
        name: r.get(1)?,
        token,
        push_url,
        group_name: r.get(3)?,
        interval_secs: r.get(4)?,
        grace_secs: r.get(5)?,
        last_push_at: r.get(6)?,
        last_status: r.get(7)?,
        last_ping_ms: r.get(8)?,
        last_msg: r.get(9)?,
        down_since: r.get(10)?,
        notify: r.get::<_, i64>(11)? != 0,
        created_at: r.get(12)?,
        public: r.get::<_, i64>(13)? != 0,
        node_id: r.get(14)?,
        chain: r.get(15)?,
        fail_streak: r.get(16)?,
        alert_after: r.get::<_, i64>(17)?.max(1),
    })
}

fn row_to_ddns_rule(r: &rusqlite::Row<'_>, keyring: &Keyring) -> rusqlite::Result<DdnsRuleRow> {
    let token_enc: String = r.get(5)?;
    let token = keyring.open(&token_enc);
    let token_set = !token.is_empty();
    Ok(DdnsRuleRow {
        id: r.get(0)?,
        node_id: r.get(1)?,
        provider: r.get(2)?,
        zone_id: r.get(3)?,
        record_name: r.get(4)?,
        token,
        token_set,
        ip_mode: r.get(6)?,
        last_ip: r.get(7)?,
        last_sync_at: r.get(8)?,
        last_error: r.get(9)?,
        enabled: r.get::<_, i64>(10)? != 0,
        created_at: r.get(11)?,
    })
}

fn row_to_incident(r: &rusqlite::Row<'_>) -> rusqlite::Result<IncidentRow> {
    let body: String = r.get(2)?;
    let node_csv: String = r.get(6)?;
    let resolved_raw: i64 = r.get(9)?;
    Ok(IncidentRow {
        message: body.clone(),
        body,
        created_at: r.get(7)?,
        id: r.get(0)?,
        node_ids: parse_id_csv(&node_csv),
        page_slug: r.get(5)?,
        resolved_at: (resolved_raw > 0).then_some(resolved_raw),
        severity: r.get(3)?,
        status: r.get(4)?,
        title: r.get(1)?,
        updated_at: r.get(8)?,
    })
}

fn weighted_median(sorted: &[(i64, u64)], total: u64) -> f64 {
    if total == 0 || sorted.is_empty() {
        return 0.0;
    }
    let lo_rank = total.div_ceil(2);
    let hi_rank = total / 2 + 1;
    let a = rank_at(sorted, lo_rank);
    let b = rank_at(sorted, hi_rank);
    ((a + b) as f64 * 50.0).round() / 100.0
}

fn weighted_percentile(sorted: &[(i64, u64)], total: u64, pct: u64) -> f64 {
    if total == 0 || sorted.is_empty() {
        return 0.0;
    }
    let rank = total.saturating_mul(pct).div_ceil(100);
    rank_at(sorted, rank.max(1)) as f64
}

fn rank_at(sorted: &[(i64, u64)], rank: u64) -> i64 {
    let mut seen = 0u64;
    for &(val, weight) in sorted {
        seen = seen.saturating_add(weight);
        if seen >= rank {
            return val;
        }
    }
    sorted.last().map_or(0, |&(val, _)| val)
}

/// Turns one finished bucket into a row per probe, stamped with the bucket's
/// start so every series lands on the same grid.
///
/// Median rather than mean: one SYN retransmit is tens of milliseconds and would
/// drag a mean, and it is the reading that is wrong rather than the link.
///
/// `latency` is null when an entire bucket timed out. `loss` is the percentage
/// that did, included only when non-zero -- a healthy day is 2,880 rows, and
/// `"loss":0` on each would add 29 kB of nothing. Rounded up, so that the absence
/// of a `loss` key means no timeouts occurred: truncating would report a bucket
/// that lost 1 of 180 as clean.
fn close_bucket(out: &mut Vec<serde_json::Value>, open: &mut Vec<(i64, Tally)>, ts: i64) {
    for (task, mut tally) in open.drain(..) {
        let answered = tally.answered();
        let mut row = serde_json::json!({"task_id": task, "ts": ts, "latency": tally.median()});
        // Only when the bucket actually varied. At the hour and six-hour windows a
        // bucket holds one sample, and a band would be a zero-height ribbon under
        // every line.
        if let (Some(lo), Some(hi)) = (tally.lo, tally.hi) {
            if hi > lo {
                row["band"] = serde_json::json!([lo, hi]);
            }
        }
        if tally.lost > 0 {
            let total = answered + tally.lost;
            row["loss"] = ((100 * tally.lost + total - 1) / total).into();
        }
        out.push(row);
    }
}

/// The id for a new row of `table`: one past every id it has issued, deleted
/// rows included. SQLite's default reissues the highest id once its row is
/// deleted, and state the hub keeps by id -- the offline sweep's absence and
/// return times, an editor opened before the delete -- would pass to the new
/// row. The high mark lives in `setting`, so a backup carries it; without one,
/// as after an upgrade, the table's own highest id stands in.
fn next_id(tx: &rusqlite::Transaction<'_>, table: &str) -> Result<i64> {
    let id = issued(tx, table)? + 1;
    put_setting(tx, &format!("{table}_id_issued"), &id.to_string())?;
    Ok(id)
}

/// The highest id `table` has issued, by its high mark or its rows.
fn issued(conn: &Connection, table: &str) -> Result<i64> {
    Ok(conn.query_row(
        &format!(
            "SELECT MAX(COALESCE((SELECT CAST(value AS INTEGER) FROM setting WHERE key = ?1), 0),
                        COALESCE((SELECT MAX(id) FROM {table}), 0))"
        ),
        [format!("{table}_id_issued")],
        |r| r.get(0),
    )?)
}

/// The tables whose ids [`next_id`] issues.
pub(crate) const ID_TABLES: [&str; 14] = [
    "node",
    "ping_task",
    "notify_channel",
    "passkey",
    "status_page",
    "incident",
    "api_key",
    "domain_watch",
    "push_monitor",
    "panel_user",
    "status_subscriber",
    "ddns_rule",
    "webpush_sub",
    "webpush_subscription",
];

fn setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT value FROM setting WHERE key = ?1", [key], |r| r.get(0)).optional()?)
}

fn put_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO setting (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// The columns [`row_to_node`] reads, in the order it reads them. Selected by
/// name and read by position: a lookup by name compares against every column of
/// the row in turn, case-insensitively, which measured 42,000 instructions per
/// node row and 6% of all the hub executed with 30 nodes reporting each second.
/// Every read of the node list -- the public page, the live push, each sweep --
/// maps all rows.
const NODE_COLUMNS: &str = "id, name, public, sort, price, currency, billing_cycle, expires_at, remark, \
     public_remark, traffic_limit, traffic_base, traffic_mode, traffic_reset_day, traffic_reset_time, billing_timezone, hostname, os, kernel, arch, virt, cpu_name, \
     cpu_cores, mem_total, swap_total, disk_total, agent_version, ip, ip_other, ipv4, ipv6, country, country_pin, ip_rir_country, \
     group_name, ipv4_pin, ipv6_pin, last_seen, notify, down_since, token, mute_until, watch_targets, probe_extra, \
     rbl_hits, rbl_checked_at";

fn row_to_node(r: &rusqlite::Row<'_>, keyring: &Keyring) -> Node {
    // A struct expression evaluates its fields in the order written, which is
    // the order of NODE_COLUMNS.
    let next = std::cell::Cell::new(0);
    let col = || next.replace(next.get() + 1);
    let s = || r.get::<_, String>(col()).unwrap_or_default();
    let n = || r.get::<_, i64>(col()).unwrap_or(0);
    let node = Node {
        id: n(),
        name: s(),
        public: r.get::<_, bool>(col()).unwrap_or(true),
        sort: n(),
        price: r.get::<_, f64>(col()).unwrap_or(0.0),
        currency: s(),
        billing_cycle: s(),
        expires_at: r.get::<_, Option<String>>(col()).unwrap_or(None),
        remark: s(),
        public_remark: s(),
        traffic_limit: n(),
        // 1024 for anything but 1000, so no stored value divides by another.
        traffic_base: if n() == 1000 { 1000 } else { 1024 },
        traffic_mode: s(),
        traffic_reset_day: n() as u32,
        traffic_reset_time: n() as u32,
        billing_timezone: s(),
        hostname: s(),
        os: s(),
        kernel: s(),
        arch: s(),
        virt: s(),
        cpu_name: s(),
        cpu_cores: n(),
        mem_total: n(),
        swap_total: n(),
        disk_total: n(),
        agent_version: s(),
        ip: s(),
        ip_other: s(),
        ipv4: s(),
        ipv6: s(),
        country: s(),
        country_pin: s(),
        ip_rir_country: s(),
        group: s(),
        ipv4_pin: s(),
        ipv6_pin: s(),
        last_seen: n(),
        notify: n() != 0,
        down_since: n(),
        token: keyring.open(&s()),
        mute_until: n(),
        watch_targets: s(),
        probe_extra: n(),
        rbl_hits: s(),
        rbl_checked_at: n(),
    };
    debug_assert_eq!(next.get(), r.as_ref().column_count(), "row_to_node reads every column of NODE_COLUMNS");
    node
}

/// The date `at` counts under for billing: its date in `zone`, less a day
/// before that day's reset time. `period_start` of it is the period `at` falls
/// in, which turns over at the reset time on the reset day and at no other
/// time. Compared as instants, so a reset time inside an hour daylight saving
/// skips takes effect as the hour ends.
pub fn billing_date(at: DateTime<Utc>, reset_time: u32, zone: &Zone) -> NaiveDate {
    let date = zone.date(at);
    let time = NaiveTime::from_num_seconds_from_midnight_opt(reset_time, 0).unwrap_or(NaiveTime::MIN);
    if at < zone.instant(date.and_time(time)) {
        date.pred_opt().unwrap_or(date)
    } else {
        date
    }
}

/// The instant the billing period after the one `at` falls in begins.
pub fn next_reset(at: DateTime<Utc>, reset_day: u32, reset_time: u32, zone: &Zone) -> DateTime<Utc> {
    let period = period_start(billing_date(at, reset_time, zone), reset_day);
    let (y, m) =
        if period.month() == 12 { (period.year() + 1, 1) } else { (period.year(), period.month() + 1) };
    let time = NaiveTime::from_num_seconds_from_midnight_opt(reset_time, 0).unwrap_or(NaiveTime::MIN);
    zone.instant(reset_in(y, m, reset_day).and_time(time))
}

/// The reset day in month `m` of year `y`, held to the month's last day.
fn reset_in(y: i32, m: u32, reset_day: u32) -> NaiveDate {
    let last = NaiveDate::from_ymd_opt(if m == 12 { y + 1 } else { y }, if m == 12 { 1 } else { m + 1 }, 1)
        .and_then(|first| first.pred_opt())
        .map_or(28, |d| d.day());
    NaiveDate::from_ymd_opt(y, m, reset_day.clamp(1, 31).min(last))
        .or_else(|| NaiveDate::from_ymd_opt(y, m, 1))
        .unwrap_or(NaiveDate::MIN)
}

/// Start of the billing period containing `today`, given a reset day of month.
/// A reset day past the end of a short month lands on that month's last day.
pub fn period_start(today: NaiveDate, reset_day: u32) -> NaiveDate {
    let this = reset_in(today.year(), today.month(), reset_day);
    if today >= this {
        this
    } else if today.month() == 1 {
        reset_in(today.year() - 1, 12, reset_day)
    } else {
        reset_in(today.year(), today.month() - 1, reset_day)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Local;

    fn db() -> Db {
        Db::open(":memory:").unwrap()
    }

    #[test]
    fn a_password_reset_is_visible_to_a_second_database_instance() {
        let temp = crate::TempDir::new("external-password-reset");
        let path = temp.0.join("hub.db");
        let path = path.to_str().unwrap();
        let running = Db::open(path).unwrap();
        running.replace_password("old-hash").unwrap();
        let expires = Utc::now().timestamp() + 60;
        assert!(running.create_password_session("old-session", expires, "old-hash").unwrap());

        let reset = Db::open(path).unwrap();
        reset.replace_password("new-hash").unwrap();

        assert_eq!(running.auth_setting("admin_password_hash").unwrap().as_deref(), Some("new-hash"));
        assert!(!running.session_valid("old-session"));
        assert!(!running.create_password_session("late-session", expires, "old-hash").unwrap());
        assert!(running.create_password_session("new-session", expires, "new-hash").unwrap());
    }

    #[test]
    fn new_sessions_reflect_account_changes_and_require_the_current_password() {
        let db = db();
        let expires = Utc::now().timestamp() + 60;
        let id = db.create_panel_user("alex", "old-hash", "operator", "a").unwrap();
        db.update_panel_user(id, &PanelUserInput {
            username: "alex".to_owned(), role: "viewer".to_owned(), allowed_groups: "b".to_owned(),
            password_hash: None,
        }).unwrap();
        let meta = db.create_verified_user_session("s1", expires, id, "alex", "old-hash").unwrap().unwrap();
        assert_eq!((meta.role.as_str(), meta.allowed_groups.as_str()), ("viewer", "b"));

        db.update_panel_user(id, &PanelUserInput {
            username: "alex".to_owned(), role: "viewer".to_owned(), allowed_groups: "b".to_owned(),
            password_hash: Some("new-hash".to_owned()),
        }).unwrap();
        assert!(!db.session_valid("s1"));
        assert!(db.create_verified_user_session("s2", expires, id, "alex", "old-hash").unwrap().is_none());
        db.delete_panel_user(id).unwrap();
        assert!(db.create_verified_user_session("s3", expires, id, "alex", "new-hash").unwrap().is_none());
    }

    #[test]
    fn changing_an_sso_provider_revokes_only_its_sessions_and_pending_signins() {
        let db = db();
        let expires = Utc::now().timestamp() + 60;
        db.set("oidc_admin_subjects", "first").unwrap();
        let epoch = db.auth_setting("oidc_session_epoch").unwrap().unwrap();
        assert!(db.create_sso_session("oidc", expires, "oidc", "first", &epoch).unwrap());
        assert!(db.create_sso_session("github", expires, "github", "123", "").unwrap());

        db.set("oidc_admin_subjects", "second").unwrap();
        assert!(!db.session_valid("oidc"));
        assert!(db.session_valid("github"));
        assert!(!db.create_sso_session("late", expires, "oidc", "first", &epoch).unwrap());
    }

    #[test]
    fn browser_push_keeps_each_status_scope_and_rechecks_admin_session() {
        let db = db();
        let expires = Utc::now().timestamp() + 60;
        db.create_session("admin", expires).unwrap();
        let page = db.create_status_page(&StatusPageInput {
            slug: "example".to_owned(), title: "Example".to_owned(), ..Default::default()
        }).unwrap();
        let endpoint = "https://push.example.com/device";
        let public = db.upsert_webpush_sub("status:example", endpoint, "p256dh", "auth", None).unwrap();
        assert!(db.upsert_webpush_sub("admin", endpoint, "p256dh", "auth", None).is_err());
        let admin = db.upsert_webpush_sub("admin", endpoint, "p256dh", "auth", Some("admin")).unwrap();

        assert_ne!(public, admin);
        assert!(db.webpush_delivery_allowed(admin).unwrap());
        assert!(db.webpush_delivery_allowed(public).unwrap());
        db.drop_session("admin").unwrap();
        assert!(!db.webpush_delivery_allowed(admin).unwrap());
        assert!(db.webpush_delivery_allowed(public).unwrap());
        db.unsubscribe_webpush("status:example", endpoint, None, "unrelated").unwrap();
        assert!(db.webpush_delivery_allowed(public).unwrap());
        db.delete_status_page(page).unwrap();
        assert!(!db.webpush_delivery_allowed(public).unwrap());
    }

    #[test]
    fn a_node_row_maps_each_column_to_its_own_field() {
        let db = db();
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "t").unwrap();
        let cols: Vec<&str> = NODE_COLUMNS.split(',').map(str::trim).collect();
        let at = |c: &str| 100 + cols.iter().position(|x| *x == c).unwrap() as i64;
        {
            let conn = db.conn();
            let numeric: Vec<String> = conn
                .prepare("SELECT name FROM pragma_table_info('node') WHERE type IN ('INTEGER', 'REAL')")
                .unwrap()
                .query_map([], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            for &c in cols.iter().filter(|c| !["id", "public", "notify", "traffic_base"].contains(*c)) {
                let sql = format!("UPDATE node SET {c} = ?1 WHERE id = ?2");
                if numeric.iter().any(|x| x == c) {
                    conn.execute(&sql, rusqlite::params![at(c), id]).unwrap();
                } else {
                    conn.execute(&sql, rusqlite::params![c, id]).unwrap();
                }
            }
            // The one value other than the default that it reads back as itself.
            conn.execute("UPDATE node SET public = 0, notify = 1, traffic_base = 1000 WHERE id = ?1", [id])
                .unwrap();
        }
        let n = db.node(id).unwrap().unwrap();
        let text = [
            (&n.name, "name"),
            (&n.currency, "currency"),
            (&n.billing_cycle, "billing_cycle"),
            (&n.remark, "remark"),
            (&n.public_remark, "public_remark"),
            (&n.traffic_mode, "traffic_mode"),
            (&n.billing_timezone, "billing_timezone"),
            (&n.hostname, "hostname"),
            (&n.os, "os"),
            (&n.kernel, "kernel"),
            (&n.arch, "arch"),
            (&n.virt, "virt"),
            (&n.cpu_name, "cpu_name"),
            (&n.agent_version, "agent_version"),
            (&n.ip, "ip"),
            (&n.ip_other, "ip_other"),
            (&n.ipv4, "ipv4"),
            (&n.ipv6, "ipv6"),
            (&n.country, "country"),
            (&n.country_pin, "country_pin"),
            (&n.ip_rir_country, "ip_rir_country"),
            (&n.group, "group_name"),
            (&n.ipv4_pin, "ipv4_pin"),
            (&n.ipv6_pin, "ipv6_pin"),
            (&n.token, "token"),
            (&n.watch_targets, "watch_targets"),
            (&n.rbl_hits, "rbl_hits"),
        ];
        let mut checked: Vec<&str> = text.iter().map(|t| t.1).collect();
        for (got, want) in text {
            assert_eq!(got, want);
        }
        let numbers = [
            (n.sort, "sort"),
            (n.price as i64, "price"),
            (n.traffic_limit, "traffic_limit"),
            (i64::from(n.traffic_reset_day), "traffic_reset_day"),
            (i64::from(n.traffic_reset_time), "traffic_reset_time"),
            (n.cpu_cores, "cpu_cores"),
            (n.mem_total, "mem_total"),
            (n.swap_total, "swap_total"),
            (n.disk_total, "disk_total"),
            (n.last_seen, "last_seen"),
            (n.down_since, "down_since"),
            (n.mute_until, "mute_until"),
            (n.probe_extra, "probe_extra"),
            (n.rbl_checked_at, "rbl_checked_at"),
        ];
        checked.extend(numbers.iter().map(|t| t.1));
        for (got, want) in numbers {
            assert_eq!(got, at(want), "{want}");
        }
        checked.extend(["id", "public", "notify", "expires_at", "traffic_base"]);
        checked.sort_unstable();
        let mut all = cols.clone();
        all.sort_unstable();
        assert_eq!(checked, all, "every column of NODE_COLUMNS is checked");
        assert_eq!(
            (n.id, n.public, n.notify, n.expires_at.as_deref(), n.traffic_base),
            (id, false, true, Some("expires_at"), 1000)
        );
    }

    #[test]
    fn an_allowed_login_stays_bound_to_the_account_it_first_signed_in_as() {
        let db = db();
        db.set_github_allowed(" Alice, ,bob,").unwrap();
        db.set(crate::auth::GITHUB_IDS, "alice:1").unwrap();
        assert_eq!(db.allowed_github_account("alice", "1").unwrap().as_deref(), Some("1"));
        assert_eq!(db.allowed_github_account("alice", "2").unwrap().as_deref(), Some("1"));
        assert_eq!(db.allowed_github_account("bob", "3").unwrap(), None);
        db.set_github_allowed("ALICE,id:3").unwrap();
        assert_eq!(db.allowed_github_account("renamed", "3").unwrap().as_deref(), Some("3"));
        db.set_github_allowed("bob").unwrap();
        db.set_github_allowed("alice,bob").unwrap();
        assert_eq!(db.allowed_github_account("alice", "2").unwrap(), None);
        db.set_github_allowed("").unwrap();
        assert_eq!(db.allowed_github_account("alice", "1").unwrap(), None);
    }

    /// One worker, as on a one-core hub: a task waiting for the writer must not
    /// keep it, or the timer below would never fire. Settings are cached and
    /// session lookups use the production file database's separate reader.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn waiting_for_the_writer_leaves_the_runtime_running() {
        let scratch = Scratch::new();
        let db = std::sync::Arc::new(Db::open(&scratch.0).unwrap());
        db.set("site_name", "RustProbe").unwrap();
        db.create_session("tok", Utc::now().timestamp() + 3600).unwrap();
        let (locked, taken) = std::sync::mpsc::channel();
        let (release, held) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|s| {
            let holder = &db;
            s.spawn(move || {
                let _conn = holder.conn();
                locked.send(()).unwrap();
                let _ = held.recv();
            });
            taken.recv().unwrap();
            assert_eq!(db.get("site_name").as_deref(), Some("RustProbe"));
            assert!(db.session_valid("tok"));
            let db = db.clone();
            tokio::spawn(async move { db.set("queued", "ok") });
            let (fired, ticks) = std::sync::mpsc::channel();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                fired.send(()).unwrap();
            });
            let outcome = ticks.recv_timeout(std::time::Duration::from_secs(5));
            drop(release);
            assert!(outcome.is_ok(), "a timer must fire while a task waits for the writer");
        });
    }

    /// The data page's counts must not queue behind history charts holding
    /// the readers, nor hold them while the public page's charts wait.
    #[test]
    fn stats_do_not_take_the_charts_reader() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        assert_eq!(db.readers.len(), READER_POOL);
        let charts: Vec<_> = db.readers.iter().map(|r| r.lock().unwrap()).collect();
        let (done, finished) = std::sync::mpsc::channel();
        let outcome = std::thread::scope(|s| {
            s.spawn(|| done.send(db.stats().is_ok()).unwrap());
            let outcome = finished.recv_timeout(std::time::Duration::from_secs(5));
            drop(charts);
            outcome
        });
        assert_eq!(outcome, Ok(true), "stats must not wait for the reader pool");
    }

    /// PRAGMA settings are per connection, so a value read through any other
    /// handle proves nothing about the one the hub writes through.
    #[test]
    fn the_tuning_pragmas_reach_the_connection_the_hub_uses() {
        let db = db();
        let conn = db.conn();
        let read = |p: &str| conn.query_row(&format!("PRAGMA {p}"), [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(read("cache_size"), -4096, "4 MiB of page cache");
        assert_eq!(read("temp_store"), 2, "temp_store = MEMORY");
        assert_eq!(read("wal_autocheckpoint"), 256);
        assert_eq!(read("journal_size_limit"), 1_048_576);
        assert_eq!(read("busy_timeout"), 5_000);
    }

    /// A real file, for the tests that exercise what happens to one. It sits alone
    /// in a [`crate::TempDir`], so its journal and every file a test puts beside it
    /// go with it.
    struct Scratch(String, #[expect(dead_code, reason = "held for its Drop")] crate::TempDir);

    impl Scratch {
        fn new() -> Self {
            let dir = crate::TempDir::new("test");
            Self(dir.0.join("monitor.db").to_string_lossy().into_owned(), dir)
        }
    }

    /// The history charts read through their own connection, so a scan never
    /// holds up the writer: a week of eight 10-second probes is 486 ms, which
    /// every agent report would otherwise wait out.
    #[test]
    fn history_is_read_while_the_writer_is_held() {
        let scratch = Scratch::new();
        let db = std::sync::Arc::new(Db::open(&scratch.0).unwrap());
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "token").unwrap();
        let task = db
            .save_ping_task(&PingTask {
                name: "probe".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes: vec![id],
                ..Default::default()
            })
            .unwrap();
        db.insert_metric(id, 60, &serde_json::json!({"cpu": 1.0})).unwrap();
        db.insert_pings(id, &[(task, 60, 42)]).unwrap();

        let writer = db.conn();
        let (send, receive) = std::sync::mpsc::channel();
        let reading = std::thread::spawn({
            let db = db.clone();
            move || {
                let span = Span::minutes(0, 60);
                let (metrics, pings) = (db.metrics(id, span).unwrap(), db.ping_records(id, span).unwrap().0);
                send.send((metrics, pings, db.ping_task_names(id).unwrap())).unwrap();
            }
        });
        // Bounded, so a read that does wait fails here rather than hanging the
        // test; released below, it then finishes.
        let read = receive.recv_timeout(std::time::Duration::from_secs(5));
        drop(writer);
        reading.join().unwrap();
        let (metrics, pings, names) = read.expect("history is read while the writer is held");
        assert_eq!((metrics.len(), pings.len()), (1, 1), "and it sees what the writer committed");
        assert_eq!(names[&task.to_string()], "probe");
    }

    /// A write committed from another process -- `--reset-password` against a
    /// running hub -- is waited for, and the batch's writes go on.
    #[test]
    fn a_write_from_another_process_does_not_fail_the_batch() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "token").unwrap();
        db.accumulate(id, "boot", (100, 0), Local::now(), None).unwrap();
        db.commit_batch();
        let other = Connection::open(&scratch.0).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        put_setting(&other, "x", "1").unwrap();
        let commit = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            other.execute_batch("COMMIT").unwrap();
        });
        db.accumulate(id, "boot", (200, 0), Local::now(), None).unwrap();
        commit.join().unwrap();
        db.touch_seen(id, 1, &serde_json::json!({})).unwrap();
        db.insert_metric(id, 60, &serde_json::json!({"cpu": 1.0})).unwrap();
    }

    /// The reports' writes share one commit: until it, only the writer sees
    /// them, and a hub closing commits what is open rather than rolling it back.
    #[test]
    fn reports_writes_are_committed_together() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "token").unwrap();
        let rows =
            |c: &Connection| c.query_row("SELECT count(*) FROM metric", [], |r| r.get::<_, i64>(0)).unwrap();
        db.insert_metric(id, 60, &serde_json::json!({"cpu": 1.0})).unwrap();
        db.accumulate(id, "boot", (100, 0), Local::now(), None).unwrap();
        let other = read_only(&scratch.0).unwrap();
        assert_eq!(rows(&other), 0, "not yet committed");
        assert_eq!(rows(&db.current()), 1, "the writer reads its own batch");
        db.commit_batch();
        assert_eq!(rows(&other), 1);
        db.insert_metric(id, 120, &serde_json::json!({"cpu": 1.0})).unwrap();
        drop(db);
        assert_eq!(rows(&read_only(&scratch.0).unwrap()), 2, "closing commits the open batch");
    }

    /// A batch that fails to commit is rolled back, every time the failure
    /// repeats, and the first batch after it clears commits as usual.
    #[test]
    fn a_batch_that_fails_to_commit_is_rolled_back_and_the_next_one_commits() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "token").unwrap();
        let rows =
            |c: &Connection| c.query_row("SELECT count(*) FROM metric", [], |r| r.get::<_, i64>(0)).unwrap();
        for (n, ts) in (1..).zip([60, 120]) {
            db.insert_metric(id, ts, &serde_json::json!({"cpu": 1.0})).unwrap();
            // A deferred foreign key is checked at COMMIT, so the commit itself
            // fails, as it does on a full disk, rather than the statement.
            db.current()
                .execute_batch(&format!(
                    "PRAGMA defer_foreign_keys = ON; UPDATE metric SET node_id = {} WHERE ts = {ts}",
                    id + 1
                ))
                .unwrap();
            db.commit_batch();
            assert_eq!(db.failing.failures(), n, "the failure is recorded");
            assert!(db.batch_lost(), "the batch is rolled back");
            assert!(db.current().is_autocommit(), "and not left open");
        }
        assert_eq!(rows(&read_only(&scratch.0).unwrap()), 0);

        db.insert_metric(id, 180, &serde_json::json!({"cpu": 1.0})).unwrap();
        db.commit_batch();
        assert!(!db.batch_lost());
        assert_eq!(rows(&read_only(&scratch.0).unwrap()), 1);
    }

    /// Chart reads kept back to back leave no commit an idle reader to
    /// checkpoint past, so the reader checkpoints for them and the WAL stays
    /// bounded however long they continue. Without that, these writes would
    /// grow it to 85 MB.
    #[test]
    fn chart_reads_back_to_back_do_not_grow_the_wal() {
        let scratch = Scratch::new();
        let db = std::sync::Arc::new(Db::open(&scratch.0).unwrap());
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "token").unwrap();
        let task = db
            .save_ping_task(&PingTask {
                name: "probe".into(),
                target: "1.1.1.1:443".into(),
                interval: 10,
                nodes: vec![id],
                ..Default::default()
            })
            .unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let readers: Vec<_> = (0..4)
            .map(|_| {
                let (db, stop) = (db.clone(), stop.clone());
                std::thread::spawn(move || {
                    while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                        db.ping_records(id, Span::minutes(0, 60)).unwrap();
                    }
                })
            })
            .collect();
        let wal = format!("{}-wal", scratch.0);
        let mut largest = 0;
        for ts in 0..20_000 {
            db.insert_pings(id, &[(task, ts * 10, 40)]).unwrap();
            largest = largest.max(bytes_of(&wal));
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        readers.into_iter().for_each(|r| r.join().unwrap());
        assert!(largest < 16 << 20, "the WAL reached {largest} bytes");
    }

    /// A closed database is one file again, as before the reader existed, so a
    /// copy of the file taken with the hub stopped holds every row.
    #[test]
    fn a_closed_database_leaves_no_wal_behind() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "token").unwrap();
        db.insert_metric(id, 60, &serde_json::json!({"cpu": 1.0})).unwrap();
        // The reader joins the WAL on its first read, not when it opens.
        db.metrics(id, Span::minutes(0, 60)).unwrap();
        drop(db);
        assert!(!std::path::Path::new(&format!("{}-wal", scratch.0)).exists());
    }

    /// Backup and restore are the two operations that can lose every row in the
    /// database, so this exercises the whole path: take a copy, modify the live
    /// database, restore the copy, and confirm the change is gone.
    #[test]
    fn a_backup_restores_the_database_it_was_taken_from() {
        let scratch = Scratch::new();
        let copy = format!("{}.copy", scratch.0);
        let db = Db::open(&scratch.0).unwrap();
        let kept =
            db.create_node(&Node { name: "backed-up".into(), ..Default::default() }, "token-kept").unwrap();
        db.backup_into(&copy).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for file in [
                scratch.0.clone(),
                format!("{}-wal", scratch.0),
                format!("{}-shm", scratch.0),
                copy.clone(),
            ] {
                let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "{file} holds the node tokens");
            }
        }

        // Everything after the copy must disappear on restore.
        db.delete_node(kept).unwrap();
        let after =
            db.create_node(&Node { name: "after".into(), ..Default::default() }, "token-after").unwrap();

        db.check_backup(&copy).unwrap();
        db.restore_from(&copy).unwrap();
        let back = db.nodes().unwrap();
        assert_eq!(back.len(), 1);
        assert_eq!((back[0].name.as_str(), back[0].token.as_str()), ("backed-up", "token-kept"));
        assert!(db.node_by_token("token-after").unwrap().is_none(), "the row made after the copy is gone");

        // The connection remains the hub's: it can write, it is on the schema this
        // build expects, and it retains the journal mode the hub opened with --
        // the copy `VACUUM INTO` wrote is not in WAL mode. Nor does it issue
        // again an id the live file had issued.
        assert!(node(&db, 1) > after, "an id issued before the restore is not issued again");
        let conn = db.conn();
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap(),
            SCHEMA_VERSION
        );
        assert_eq!(conn.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0)).unwrap(), "wal");
    }

    /// An unknown pragma is a silent no-op in SQLite, so only reading it back
    /// shows the setting took.
    #[test]
    fn temporary_files_go_beside_the_database() {
        let database = std::env::temp_dir().join("monitor.db");
        temp_files_beside(&database.to_string_lossy()).unwrap();
        let set: String = Connection::open_in_memory()
            .unwrap()
            .query_row("PRAGMA temp_store_directory", [], |r| r.get(0))
            .unwrap();
        // The parent, not `temp_dir()` itself, which keeps a trailing slash from TMPDIR.
        assert_eq!(set, database.parent().unwrap().to_string_lossy());
    }

    /// The upload behind restore is an externally supplied file. Each case here
    /// is a way for it not to be a hub backup, and every one must be caught
    /// before a single page is copied over live data.
    #[test]
    fn restore_refuses_anything_that_is_not_a_backup_of_this_hub() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let bad = format!("{}.copy", scratch.0);
        // Each refusal carries a message the panel shows, never a bare 500.
        let refused = |why: &str| {
            let e = db.check_backup(&bad).unwrap_err();
            assert!(e.downcast_ref::<crate::Shown>().is_some(), "{why}: {e:#}");
            e.to_string()
        };

        std::fs::write(&bad, b"this is not a database at all").unwrap();
        refused("not SQLite");

        let _ = std::fs::remove_file(&bad);
        let empty = Connection::open(&bad).unwrap();
        empty.execute_batch("CREATE TABLE unrelated (a)").unwrap();
        refused("SQLite, but not this schema");

        // A file carrying its own code where a table belongs: the restore copies
        // pages, so that schema would become the one the hub runs every statement
        // against.
        empty.execute_batch(&SCHEMA.replace("PRAGMA journal_mode = WAL;", "")).unwrap();
        empty
            .execute_batch(
                "DROP TABLE session; CREATE VIEW session AS SELECT 1 AS token_hash, 2 AS expires_at",
            )
            .unwrap();
        refused("a view where a table belongs");

        // Eight tables with the right names and none of the right columns. Every
        // gate above passes: it is a healthy SQLite file, it carries no view or
        // trigger, all eight names are present, it stamps itself with this build's
        // version and uses the same page size. Restoring copies pages, so those
        // columns would become the ones the hub runs every statement against,
        // leaving the panel reporting a failed restore over a database already
        // replaced.
        let _ = std::fs::remove_file(&bad);
        let shaped = Connection::open(&bad).unwrap();
        for table in TABLES {
            shaped.execute_batch(&format!("CREATE TABLE {table} (x TEXT)")).unwrap();
        }
        shaped.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}")).unwrap();
        // Which table fails first follows the order of TABLES and is incidental;
        // naming the table and the columns is what matters.
        let missing = refused("tables without their columns");
        assert!(missing.contains("表缺少字段"), "{missing}");

        // From a hub carrying a schema this build has never seen.
        let _ = std::fs::remove_file(&bad);
        let newer = Connection::open(&bad).unwrap();
        newer.execute_batch(SCHEMA).unwrap();
        newer.execute_batch(&format!("PRAGMA user_version = {}", SCHEMA_VERSION + 1)).unwrap();
        refused("from a newer hub");

        newer.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}")).unwrap();
        // Every table right, and SQL of the file's own that every later write
        // would run.
        newer
            .execute_batch("CREATE TRIGGER t AFTER INSERT ON session BEGIN UPDATE node SET remark = 'x'; END")
            .unwrap();
        refused("a trigger beside the right tables");
        newer.execute_batch("DROP TRIGGER t").unwrap();
        db.check_backup(&bad).unwrap();
    }

    /// `oldest` is what the data page compares against the retention window, so it
    /// must span both pruned tables rather than whichever happens to have rows.
    #[test]
    fn stats_report_the_earliest_history_row_and_the_window_it_is_kept_for() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let id = node(&db, 1);
        let now = Utc::now().timestamp();

        assert_eq!(db.stats().unwrap()["oldest"], serde_json::Value::Null, "no history, no start");
        assert_eq!(db.stats().unwrap()["oldest_ago"], serde_json::Value::Null, "the panel shows a dash");
        assert_eq!(
            db.stats().unwrap()["retention"],
            DEFAULT_RETENTION_DAYS,
            "an unset window is the default"
        );

        db.insert_metric(id, now - 3 * 86_400, &serde_json::json!({"cpu": 1.0})).unwrap();
        assert_eq!(db.stats().unwrap()["oldest"], now - 3 * 86_400);
        let ago = db.stats().unwrap()["oldest_ago"].as_i64().unwrap();
        assert!((ago - 3 * 86_400).abs() <= 1, "counted on the hub's clock");

        // Older, and in the other table: the earlier of the two prevails. The probe
        // must be assigned, or the result is not this node's to file.
        let task = db
            .save_ping_task(&PingTask {
                id: 0,
                name: "p".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes: vec![id],
                ..Default::default()
            })
            .unwrap();
        db.insert_pings(id, &[(task, now - 9 * 86_400, 12)]).unwrap();
        assert_eq!(db.stats().unwrap()["oldest"], now - 9 * 86_400);

        // And the hourly tier, which outlives both.
        db.insert_pings(id, &[(task, now - 40 * 86_400, 12)]).unwrap();
        db.roll_up(now, 90).unwrap();
        db.prune(90).unwrap();
        assert_eq!(db.stats().unwrap()["oldest"], (now - 40 * 86_400).div_euclid(3_600) * 3_600);

        db.set("retention_days", "9999").unwrap();
        assert_eq!(db.stats().unwrap()["retention"], MAX_RETENTION_DAYS, "a stored window is still clamped");
    }

    /// Deleted rows leave free pages behind; only a rebuild returns them to the
    /// filesystem, and in WAL mode only after the checkpoint.
    #[test]
    fn vacuum_gives_the_deleted_pages_back_to_the_filesystem() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let id = node(&db, 1);
        let now = Utc::now().timestamp();
        let sample = serde_json::json!({"cpu": 1.0, "mem_used": 1, "swap_used": 1, "disk_used": 1,
            "net_rx": 1, "net_tx": 1, "tcp": 1, "udp": 1, "procs": 1});
        // Every row strictly before `now`: `prune(0)` cuts at its own `Utc::now()`,
        // and `ts < cutoff` would spare a row stamped in the same second the prune
        // runs.
        for i in 1..=20_000 {
            db.insert_metric(id, now - i, &sample).unwrap();
        }
        let _ = db.conn().query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        let fat = on_disk(&scratch.0);
        // Folded first, as the hourly pass does: minute rows outlive the window
        // until their hour is folded. Dated past the lateness allowance, and
        // with a later row from a node removed afterwards, so the last hour
        // counts as complete.
        let later = node(&db, 2);
        db.insert_metric(later, now + 2 * 3_600, &sample).unwrap();
        db.roll_up(now + 3 * 3_600, 1).unwrap();
        db.delete_node(later).unwrap();
        db.prune(0).unwrap();

        let freed = db.vacuum().unwrap();
        assert!(freed > 0, "a vacuum after deleting 20 000 rows has to return space");
        assert!(on_disk(&scratch.0) < fat);
        assert_eq!(db.stats().unwrap()["rows"]["metric"], 0);
        assert_eq!(db.nodes().unwrap().len(), 1, "vacuum keeps the rows that are left");
    }

    fn node(db: &Db, reset_day: u32) -> i64 {
        let token = format!("token-{}", rand::random::<u32>());
        db.create_node(&Node { name: "n".into(), traffic_reset_day: reset_day, ..Default::default() }, &token)
            .unwrap()
    }

    /// The country is derived from the address, so it must be dropped the moment
    /// the address no longer matches -- and only then, or every reconnect would
    /// spend an outbound request repeating a settled lookup.
    #[test]
    fn a_country_outlives_a_reconnect_and_dies_with_the_address_it_came_from() {
        let db = db();
        let id = node(&db, 1);
        let facts = serde_json::json!({"hostname": "h"});
        let save = |ip: &str| db.save_facts(id, &facts, ip, ip).unwrap();
        let stored = || db.node(id).unwrap().unwrap().country;

        assert!(save("198.51.100.4"), "a node with no country is owed a lookup");
        db.set_country(id, "US", "198.51.100.4").unwrap();
        assert!(!save("198.51.100.4"), "the same address asks nothing a second time");
        assert_eq!(stored(), "US");
        assert!(save("203.0.113.9"), "a new address is a new question");
        assert_eq!(stored(), "", "and the old answer no longer shows");
        assert!(db.country_owed(id, "203.0.113.9").unwrap(), "owed until an answer lands");
        assert!(!db.country_owed(id, "198.51.100.4").unwrap(), "nothing is owed for an address left behind");

        // A lookup issued for the old address, arriving after the move.
        db.set_country(id, "US", "198.51.100.4").unwrap();
        assert_eq!(stored(), "", "an answer about an address the node has left is dropped");
        db.set_country(id, "JP", "203.0.113.9").unwrap();
        assert_eq!(stored(), "JP", "the answer about the address it is at now lands");
        assert!(!db.country_owed(id, "203.0.113.9").unwrap());

        // The source, not the connection address, is what the country belongs to:
        // a proxy exit changing under a node with a public interface address
        // leaves the badge alone.
        assert!(!db.save_facts(id, &facts, "198.51.100.77", "203.0.113.9").unwrap());
        assert_eq!(stored(), "JP");
        // Nothing public to look up: no country, and none owed.
        assert!(!db.save_facts(id, &facts, "192.168.1.2", "").unwrap());
        assert_eq!(stored(), "");
    }

    /// A reboot: the first hello carries only the v6, the next one the v4 again.
    /// The detour spends the node's hourly lookup, so the address returned to
    /// must be answered from the row.
    #[test]
    fn a_country_returns_with_the_address_it_came_from() {
        let db = db();
        let id = node(&db, 1);
        let facts = serde_json::json!({});
        let save = |source: &str| db.save_facts(id, &facts, "198.51.100.4", source).unwrap();
        let stored = || db.node(id).unwrap().unwrap().country;
        let (v4, v6) = ("198.51.100.4", "2001:db8::5");

        save(v4);
        db.set_country(id, "RU", v4).unwrap();
        assert!(save(v6), "an address never answered is asked about");
        db.set_country(id, "US", v6).unwrap();
        assert!(!save(v4), "the address before it is not asked about again");
        assert_eq!(stored(), "RU");
        assert!(!save(v6), "nor, after that, the one in between");
        assert_eq!(stored(), "US");

        // Addresses never answered pass through without displacing the last answer.
        assert!(save("203.0.113.9"));
        assert!(save("203.0.113.10"));
        assert!(!save(v6));
        assert_eq!(stored(), "US");
    }

    /// A hub before schema 5 looked every country up from `ip`. After the
    /// upgrade a node whose source is still `ip` keeps its badge, and one whose
    /// public interface address now takes precedence is asked about again.
    #[test]
    fn countries_stored_before_the_source_column_belong_to_the_connection_address() {
        let db = db();
        let (kept, moved) = (node(&db, 1), node(&db, 1));
        let facts = serde_json::json!({});
        for id in [kept, moved] {
            db.save_facts(id, &facts, "198.51.100.4", "198.51.100.4").unwrap();
            db.set_country(id, "SG", "198.51.100.4").unwrap();
        }
        {
            let conn = db.conn();
            conn.execute_batch("ALTER TABLE node DROP COLUMN country_ip").unwrap();
            migrate(&conn, 4, &db.keyring).unwrap();
        }
        assert!(!db.save_facts(kept, &facts, "198.51.100.4", "198.51.100.4").unwrap());
        assert_eq!(db.node(kept).unwrap().unwrap().country, "SG");
        assert!(db.save_facts(moved, &facts, "198.51.100.4", "2001:db8::5").unwrap());
        assert_eq!(db.node(moved).unwrap().unwrap().country, "");
    }

    #[test]
    fn traffic_survives_a_reboot_instead_of_resetting() {
        let db = db();
        let id = node(&db, 1);

        // The first report only establishes the baseline.
        let t = db.accumulate(id, "boot-a", (5_000, 3_000), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (0, 0));

        let t = db.accumulate(id, "boot-a", (9_000, 6_000), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (4_000, 3_000));

        // Reboot: a new boot_id with counters restarting near zero. The total must
        // not fall back to the fresh value, and the 700 bytes moved before the
        // first report are not booked, nothing having measured them.
        let t = db.accumulate(id, "boot-b", (700, 400), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (4_000, 3_000), "a reboot must not reset the total");

        // Counting resumes from the new baseline.
        let t = db.accumulate(id, "boot-b", (1_700, 900), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (5_000, 3_500));
        assert_eq!((t.month_rx, t.month_tx), (5_000, 3_500));
    }

    /// One install command pasted onto a second machine: both agents answer for
    /// the same node and evict each other, so the hub sees two boot_ids
    /// alternating, each with its own lifetime counter. Booking those would add
    /// roughly 180 GB per swap to a total that only increases.
    #[test]
    fn two_machines_sharing_one_token_cannot_inflate_the_total() {
        let db = db();
        let id = node(&db, 1);
        let (a, b) = (100_000_000_000, 80_000_000_000); // two lifetime counters

        db.accumulate(id, "boot-a", (a, a), Local::now(), None).unwrap();
        let t = db.accumulate(id, "boot-a", (a + 1_000, a + 1_000), Local::now(), None).unwrap();
        assert_eq!(t.total_rx, 1_000, "the real machine's own traffic still counts");

        // Every swap presents a boot_id with no baseline, so every swap books
        // nothing.
        for round in 0..3 {
            db.accumulate(id, "boot-b", (b + round, b + round), Local::now(), None).unwrap();
            db.accumulate(id, "boot-a", (a + 1_000 + round, a + 1_000 + round), Local::now(), None).unwrap();
        }
        let t = db.all_traffic()[&id].clone();
        assert!(t.total_rx < 10_000, "six swaps booked {} bytes, not a lifetime counter", t.total_rx);
    }

    /// A machine that rebooted while the hub was not hearing from it books its
    /// counters since boot; a second machine on the token, booted before the
    /// last report, and a change of interfaces alone do not.
    #[test]
    fn a_reboot_after_the_node_was_last_seen_books_the_counters_since_boot() {
        let db = db();
        let id = node(&db, 1);
        let now = Local::now();
        let total = |epoch: &str, counters: i64, booted: i64| {
            db.accumulate(id, epoch, (counters, counters), now, Some(booted)).unwrap().total_rx
        };
        assert_eq!(total("k1/a", 500_000_000_000, 0), 0, "a first reading is a baseline");
        db.touch_seen(id, 1_000, &serde_json::Value::Null).unwrap();
        assert_eq!(total("k1/b", 600_000_000_000, 2_000), 0, "the interfaces changed, the kernel did not");
        assert_eq!(total("k2/b", 80_000_000_000, 900), 0, "booted before the node was last seen");
        assert_eq!(total("k3/b", 7_000, 2_000), 7_000, "booted after it, from zero");
        assert_eq!(total("k3/b", 7_500, 2_000), 7_500);
    }

    #[test]
    fn a_shrinking_reading_re_aligns_instead_of_re_counting_history() {
        let db = db();
        let id = node(&db, 1);
        db.accumulate(id, "boot-a", (10_000, 10_000), Local::now(), None).unwrap();
        let t = db.accumulate(id, "boot-a", (12_000, 12_000), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (2_000, 2_000));

        // The same boot with a reduced reading: an interface included in the sum
        // has gone, so this is the remainder of the machine's history rather than
        // new bytes.
        let t = db.accumulate(id, "boot-a", (500, 500), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (2_000, 2_000));

        // Aligned to the smaller baseline, counting resumes from there.
        let t = db.accumulate(id, "boot-a", (900, 900), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (2_400, 2_400));

        // A new boot realigns identically, for the same reason: it has no baseline
        // either.
        let t = db.accumulate(id, "boot-b", (300, 300), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (2_400, 2_400));

        // One direction shrinking does not deprive the other of its increment.
        let t = db.accumulate(id, "boot-b", (100, 900), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx), (2_400, 3_000));
    }

    /// The two counters that restart on their own schedules, against a total that
    /// never does. Each derives from its own stored date, so a rollover must leave
    /// the other untouched.
    #[test]
    fn day_and_month_restart_independently_while_the_total_keeps_climbing() {
        let db = db();
        let id = node(&db, 1);
        db.accumulate(id, "boot-a", (0, 0), Local::now(), None).unwrap();
        let t = db.accumulate(id, "boot-a", (8_000, 4_000), Local::now(), None).unwrap();
        assert_eq!((t.day_rx, t.day_tx), (8_000, 4_000));
        assert_eq!((t.month_rx, t.month_tx), (8_000, 4_000));

        // Midnight passes, forced through the stored date the rollover reads.
        db.conn().execute("UPDATE traffic SET day_start='1999-01-01' WHERE node_id=?1", [id]).unwrap();
        let t = db.accumulate(id, "boot-a", (9_500, 4_600), Local::now(), None).unwrap();
        assert_eq!((t.day_rx, t.day_tx), (1_500, 600), "a new day counts only this report's delta");
        assert_eq!(t.month_rx, 9_500, "the month is not a day");
        assert_eq!(t.total_rx, 9_500, "and the total is neither");

        // The billing period then rolls over, partway through that same day.
        db.conn().execute("UPDATE traffic SET month_start='1999-01-01' WHERE node_id=?1", [id]).unwrap();
        let t = db.accumulate(id, "boot-a", (10_000, 4_700), Local::now(), None).unwrap();
        assert_eq!((t.month_rx, t.month_tx), (500, 100), "a new period counts only this report's delta");
        assert_eq!((t.day_rx, t.day_tx), (2_000, 700), "the day carries on across a billing rollover");
        assert_eq!(t.total_rx, 10_000, "lifetime total is untouched by either rollover");
    }

    /// A reading is dated by its arrival, which for one held back over a boundary
    /// is earlier than its booking. It must never take the row back into a period
    /// already stamped on it, as the panel stamps the current one with a
    /// correction. A later date still moves the period, as a changed reset day
    /// requires, and a stamp later than today is not held to.
    #[test]
    fn a_reading_is_never_booked_into_a_period_already_left() {
        use chrono::TimeZone;
        let db = db();
        let id = node(&db, 20);
        let on = |d: u32| Local.with_ymd_and_hms(2026, 9, d, 12, 0, 0).unwrap();
        db.accumulate(id, "boot-a", (1_000, 0), on(24), None).unwrap();
        db.accumulate(id, "boot-a", (3_000, 0), on(24), None).unwrap();
        let t = db.accumulate(id, "boot-a", (3_500, 0), on(23), None).unwrap();
        assert_eq!(t.day_rx, 2_500, "a reading dated the day before does not restart today");
        assert_eq!(t.month_start, "2026-09-20");

        // The reset day moves to the 1st: the period now starts earlier, and a
        // reading dated after the stamp still switches to it.
        db.update_node(id, &NodePatch { traffic_reset_day: Some(1), ..Default::default() }).unwrap();
        let t = db.accumulate(id, "boot-a", (4_000, 0), on(24), None).unwrap();
        assert_eq!((t.month_start.as_str(), t.month_rx), ("2026-09-01", 500));

        // A correction stamps the current period; a reading from the one before,
        // held over the boundary, lands on top of it rather than discarding it.
        db.set_traffic(id, &TrafficPatch { month_rx: Some(10_000), ..Default::default() }).unwrap();
        let t =
            db.accumulate(id, "boot-a", (4_500, 0), Local::now() - chrono::Duration::days(40), None).unwrap();
        assert_eq!(t.month_rx, 10_500, "the correction survives a reading dated before it");

        // A clock a year ahead stamps its own day and period. Once it is stepped
        // back, the next reading returns the row to today.
        db.accumulate(id, "boot-a", (5_000, 0), Local::now() + chrono::Duration::days(365), None).unwrap();
        db.accumulate(id, "boot-a", (5_200, 0), Local::now(), None).unwrap();
        let t = db.all_traffic().remove(&id).unwrap();
        assert_eq!((t.day_rx, t.month_rx), (200, 200), "today reads what moved today, not zero");
    }

    /// The other half of the rollover: the counters restart on the node's next
    /// report, so a node silent since before a boundary still holds the previous
    /// period's bytes on disk. The read side must not return those.
    #[test]
    fn a_node_that_went_quiet_before_a_boundary_reads_as_zero_this_period() {
        let db = db();
        let id = node(&db, 1);
        db.accumulate(id, "boot-a", (0, 0), Local::now(), None).unwrap();
        db.accumulate(id, "boot-a", (8_000, 4_000), Local::now(), None).unwrap();
        assert_eq!(db.all_traffic()[&id].day_rx, 8_000, "still today, so it still counts");

        // Offline across both boundaries, with no report to restart either.
        db.conn()
            .execute(
                "UPDATE traffic SET day_start='1999-01-01', month_start='1999-01-01' WHERE node_id=?1",
                [id],
            )
            .unwrap();
        let t = db.all_traffic()[&id].clone();
        assert_eq!((t.day_rx, t.day_tx), (0, 0), "yesterday's bytes are not today's");
        assert_eq!((t.month_rx, t.month_tx), (0, 0), "last period's bytes are not this period's");
        assert_eq!(t.month_start, period_start(Local::now().date_naive(), 1).to_string());
        assert_eq!((t.total_rx, t.total_tx), (8_000, 4_000), "the lifetime total never resets");
    }

    /// Received 3, sent 5. "up" is the node's upload, which it sends.
    #[test]
    fn usage_is_counted_the_way_the_plan_meters_it() {
        let t = Traffic { month_rx: 3, month_tx: 5, ..Default::default() };
        assert_eq!(["sum", "up", "down", "max"].map(|mode| t.month_used(mode)), [8, 5, 3, 5]);
    }

    #[test]
    fn period_start_handles_short_months_and_wraparound() {
        let d = |y, m, day| NaiveDate::from_ymd_opt(y, m, day).unwrap();
        // Reset on the 15th, today the 20th: the current month.
        assert_eq!(period_start(d(2026, 3, 20), 15), d(2026, 3, 15));
        // The reset day itself counts as the start of the new period.
        assert_eq!(period_start(d(2026, 3, 15), 15), d(2026, 3, 15));
        // Before the reset day the period began in the previous month.
        assert_eq!(period_start(d(2026, 3, 10), 15), d(2026, 2, 15));
        // January rolls back into the previous year.
        assert_eq!(period_start(d(2026, 1, 10), 15), d(2025, 12, 15));
        // Day 31 in February clamps to the 28th; 2028 is a leap year.
        assert_eq!(period_start(d(2026, 2, 28), 31), d(2026, 2, 28));
        assert_eq!(period_start(d(2028, 2, 29), 31), d(2028, 2, 29));
    }

    fn utc(s: &str) -> DateTime<Utc> {
        chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").unwrap().and_utc()
    }

    /// A provider in Los Angeles resetting on the 15th at 08:30:17: the period
    /// turns at that instant and no other, through daylight saving and a short
    /// month.
    #[test]
    fn a_billing_period_turns_at_the_reset_time_in_the_providers_zone() {
        let la = Zone::parse("America/Los_Angeles").unwrap();
        let period = |at: &str, day, time| period_start(billing_date(utc(at), time, &la), day).to_string();
        let time = 8 * 3_600 + 30 * 60 + 17;
        // 08:30:17 PST is 16:30:17 UTC; under PDT in July, 15:30:17.
        assert_eq!(period("2026-01-15 16:30:16", 15, time), "2025-12-15");
        assert_eq!(period("2026-01-15 16:30:17", 15, time), "2026-01-15");
        assert_eq!(period("2026-07-15 15:30:16", 15, time), "2026-06-15");
        assert_eq!(period("2026-07-15 15:30:17", 15, time), "2026-07-15");
        // 02:30 on the day 02:00-03:00 is skipped: 03:00 PDT, 10:00 UTC.
        assert_eq!(period("2026-03-08 09:59:59", 8, 9_000), "2026-02-08");
        assert_eq!(period("2026-03-08 10:00:00", 8, 9_000), "2026-03-08");
        // Day 31 in February: the 28th, at the reset time.
        assert_eq!(period("2026-02-28 16:30:16", 31, time), "2026-01-31");
        assert_eq!(period("2026-02-28 16:30:17", 31, time), "2026-02-28");
        assert_eq!(next_reset(utc("2026-01-20 00:00:00"), 15, time, &la), utc("2026-02-15 16:30:17"));
        assert_eq!(next_reset(utc("2026-12-20 00:00:00"), 15, time, &la), utc("2027-01-15 16:30:17"));
        // Unset, the reset is midnight in the hub's zone.
        let hub = Zone::parse("Asia/Shanghai").unwrap();
        assert_eq!(
            period_start(billing_date(utc("2026-03-31 15:59:59"), 0, &hub), 1).to_string(),
            "2026-03-01"
        );
        assert_eq!(
            period_start(billing_date(utc("2026-03-31 16:00:00"), 0, &hub), 1).to_string(),
            "2026-04-01"
        );
    }

    /// The month follows the node's billing zone and the day the hub's zone,
    /// both read at booking.
    #[test]
    fn a_reading_is_dated_on_the_providers_calendar_and_the_hubs() {
        let db = db();
        db.set("timezone", "Asia/Shanghai").unwrap();
        let id = node(&db, 1);
        let book = |rx, at| db.accumulate(id, "b", (rx, 0), utc(at), None).unwrap();
        book(0, "2026-03-31 15:59:00");
        let t = book(100, "2026-03-31 15:59:59");
        assert_eq!((t.month_start.as_str(), t.month_rx, t.day_rx), ("2026-03-01", 100, 100));
        let t = book(150, "2026-03-31 16:00:00");
        assert_eq!(
            (t.month_start.as_str(), t.month_rx, t.day_rx),
            ("2026-04-01", 50, 50),
            "Shanghai's midnight"
        );

        let patch = NodePatch {
            traffic_reset_day: Some(15),
            traffic_reset_time: Some(8 * 3_600),
            billing_timezone: Some("America/Los_Angeles".into()),
            ..Default::default()
        };
        assert!(db.update_nodes(&[id], &patch).unwrap());
        // 08:00 PDT on 15 April is 15:00 UTC, 23:00 in Shanghai.
        let t = book(200, "2026-04-15 14:59:59");
        assert_eq!(
            (t.month_start.as_str(), t.month_rx),
            ("2026-03-15", 50),
            "the changed reset day restarts the month"
        );
        let t = book(260, "2026-04-15 15:00:00");
        assert_eq!((t.month_start.as_str(), t.month_rx), ("2026-04-15", 60), "the provider's reset");
        assert_eq!(t.day_rx, 110, "still the same day in Shanghai");
        assert_eq!(t.next_reset, utc("2026-05-15 15:00:00").timestamp());
    }

    #[test]
    fn deleting_a_node_takes_its_data_with_it() {
        let db = db();
        let id = node(&db, 1);
        let probe = |nodes| PingTask {
            id: 0,
            name: "cm".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            nodes,
            ..Default::default()
        };
        let task = db.save_ping_task(&probe(vec![id])).unwrap();
        db.accumulate(id, "b", (10, 10), Local::now(), None).unwrap();
        db.insert_metric(id, 1, &serde_json::json!({"cpu": 1.0})).unwrap();
        db.insert_pings(id, &[(task, 1, 42)]).unwrap();
        db.delete_node(id).unwrap();
        assert!(db.node(id).unwrap().is_none());
        let pings = db
            .conn()
            .query_row("SELECT COUNT(*) FROM ping_record WHERE node_id = ?1", [id], |r| r.get::<_, i64>(0))
            .unwrap();
        assert_eq!(pings, 0, "ping_record has no foreign key to cascade through");
        assert_eq!(db.metrics(id, Span::minutes(0, 60)).unwrap().len(), 0);
        assert!(!db.all_traffic().contains_key(&id));
        // Ticked in an editor opened before the delete: a sentence, not a 500.
        let gone = db.save_ping_task(&probe(vec![id])).unwrap_err();
        assert_eq!(
            gone.downcast_ref::<crate::Shown>().map(|s| s.0.as_str()),
            Some(Db::DELETED_TICKED),
            "{gone:#}"
        );

        assert_ne!(node(&db, 1), id, "a deleted node's id is not issued again");
    }

    /// The mirror of the sweep above, on the other key of the same table.
    #[test]
    fn deleting_a_probe_takes_its_history_with_it() {
        let db = db();
        let id = node(&db, 1);
        let probe = |name: &str| PingTask {
            id: 0,
            name: name.into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            nodes: vec![id],
            ..Default::default()
        };
        let old = db.save_ping_task(&probe("tokyo")).unwrap();
        db.insert_pings(id, &[(old, 1, 999)]).unwrap();
        db.delete_ping_task(old).unwrap();
        let pings = db
            .conn()
            .query_row("SELECT COUNT(*) FROM ping_record WHERE task_id = ?1", [old], |r| r.get::<_, i64>(0))
            .unwrap();
        assert_eq!(pings, 0, "ping_record has no foreign key to cascade through");

        let fresh = db.save_ping_task(&probe("singapore")).unwrap();
        assert_ne!(fresh, old, "a deleted probe's id is not issued again");
    }

    /// A database from a release without high marks: the newest node and probe
    /// deleted before anything is created keep their ids out of circulation.
    #[test]
    fn an_upgraded_database_does_not_reissue_the_newest_ids() {
        let scratch = Scratch::new();
        let path = &scratch.0;
        let db = Db::open(path).unwrap();
        let (_, newest) = (node(&db, 1), node(&db, 1));
        let probe = |name: &str| PingTask {
            name: name.into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            nodes: vec![newest],
            ..Default::default()
        };
        let task = db.save_ping_task(&probe("tokyo")).unwrap();
        // As the release before the marks left it.
        db.conn().execute("DELETE FROM setting WHERE key LIKE '%_id_issued'", []).unwrap();
        drop(db);

        let db = Db::open(path).unwrap();
        db.delete_ping_task(task).unwrap();
        db.delete_node(newest).unwrap();
        assert!(node(&db, 1) > newest, "the newest node's id is issued again");
        assert!(db.save_ping_task(&probe("osaka")).is_err(), "the probe names a deleted node");
        let other = node(&db, 1);
        let fresh = db.save_ping_task(&PingTask { nodes: vec![other], ..probe("osaka") }).unwrap();
        assert!(fresh > task, "the newest probe's id is issued again");
    }

    /// An earlier build deleting a node or a probe runs only its own statements,
    /// those of v1.3.1 below, and knows nothing of `ping_hour`. Rows it leaves
    /// would stay behind under an id no node or probe holds, once the newer
    /// build is back.
    #[test]
    fn an_earlier_builds_deletes_clear_the_hourly_probe_rows() {
        let db = db();
        let (kept_node, gone_node) = (node(&db, 1), node(&db, 1));
        let probe = || PingTask {
            id: 0,
            name: "p".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            nodes: vec![kept_node, gone_node],
            ..Default::default()
        };
        let (kept_task, gone_task) =
            (db.save_ping_task(&probe()).unwrap(), db.save_ping_task(&probe()).unwrap());
        let conn = db.conn();
        for n in [kept_node, gone_node] {
            for t in [kept_task, gone_task] {
                conn.execute("INSERT INTO ping_hour VALUES (?1, ?2, 3600, 60, 0, 42, 40, 44)", params![n, t])
                    .unwrap();
            }
        }
        conn.execute_batch(&format!(
            "DELETE FROM ping_record WHERE node_id = {gone_node}; DELETE FROM node WHERE id = {gone_node};
             DELETE FROM ping_record WHERE task_id = {gone_task}; DELETE FROM ping_task WHERE id = {gone_task};"
        ))
        .unwrap();
        let left: Vec<(i64, i64)> = conn
            .prepare("SELECT node_id, task_id FROM ping_hour")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(left, [(kept_node, kept_task)]);
    }

    /// `ping_hour` refers to `ping_task`, so a result filed under a probe that
    /// no longer exists would fail the fold of its hour on every pass.
    #[test]
    fn a_result_left_by_a_deleted_probe_does_not_stop_the_rollup() {
        let db = db();
        let id = node(&db, 1);
        let now = Utc::now().timestamp();
        let hour = (now - 3 * 3_600).div_euclid(3_600) * 3_600;
        db.conn().execute("INSERT INTO ping_record VALUES (?1, 999, ?2, 42)", params![id, hour]).unwrap();
        db.insert_metric(id, hour, &serde_json::json!({"cpu": 1.0})).unwrap();
        // Still reporting: an hour folds once a later row is stored.
        db.insert_metric(id, now - 60, &serde_json::json!({"cpu": 1.0})).unwrap();
        assert!(db.roll_up(now, 1).unwrap() > 0);
        let folded: i64 = db
            .conn()
            .query_row(
                "SELECT count(*) FROM metric_hour WHERE node_id=?1 AND ts=?2",
                params![id, hour],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(folded, 1, "the hour is folded");
    }

    /// Counted directly from the table rather than read back through
    /// `ping_records`: that query filters on the node's assignments, so a row
    /// written under a probe it does not have is invisible to it. An assertion
    /// made through it therefore could not fail for the write this test exists to
    /// prevent.
    #[test]
    fn a_result_for_a_probe_this_node_does_not_have_is_not_stored() {
        let db = db();
        let mine = node(&db, 1);
        let other = node(&db, 1);
        let rows = || db.conn().query_row("SELECT COUNT(*) FROM ping_record", [], |r| r.get::<_, i64>(0));
        let task = db
            .save_ping_task(&PingTask {
                id: 0,
                name: "p".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes: vec![mine],
                ..Default::default()
            })
            .unwrap();

        db.insert_pings(mine, &[(task, 1, 42)]).unwrap();
        assert_eq!(rows().unwrap(), 1, "the node the probe is assigned to files its own result");

        // A probe that exists but belongs to another node, and ids naming no probe
        // at all: what a node token can place on the wire.
        db.insert_pings(other, &[(task, 1, 42)]).unwrap();
        for invented in [7, 999_999, i64::from(i32::MAX) + 1] {
            db.insert_pings(mine, &[(invented, 1, 42)]).unwrap();
        }
        assert_eq!(rows().unwrap(), 1, "nothing else reaches the table");

        // Deleting the probe also ends its node's results, so one already in flight
        // cannot land after the sweep and stay behind under an id no probe holds.
        db.delete_ping_task(task).unwrap();
        db.insert_pings(mine, &[(task, 2, 42)]).unwrap();
        assert_eq!(rows().unwrap(), 0, "a late result for a deleted probe is dropped");
    }

    /// The strings in a `hello` come from an unvouched machine, and six of them go
    /// straight into the frame pushed to the public page every two seconds, so
    /// their length cannot be the node's to choose. `api` enforces the same bound
    /// on the one string `agent_register` accepts.
    #[test]
    fn facts_from_an_unvouched_machine_cannot_choose_their_own_length() {
        let db = db();
        let id = node(&db, 1);
        db.save_facts(id, &serde_json::json!({"os": "A".repeat(10_000), "hostname": "x\u{7}y"}), "ip", "")
            .unwrap();
        let stored = db.node(id).unwrap().unwrap();
        assert_eq!(stored.os.chars().count(), 128);
        assert_eq!(stored.hostname, "xy", "control characters break the panel's rows");

        db.save_facts(id, &serde_json::json!({"os": "<img src=x onerror=\"a()\">'Debian'"}), "ip", "")
            .unwrap();
        assert_eq!(
            db.node(id).unwrap().unwrap().os,
            "img src=x onerror=a()Debian",
            "no markup reaches a theme"
        );
    }

    /// The address seen in the other family arrives on its own connection, in no
    /// fixed order against the hello, and must not be wiped by it.
    #[test]
    fn the_address_seen_in_the_other_family_survives_a_hello() {
        let db = db();
        let id = node(&db, 1);
        db.set_ip_other(id, "2001:db8:1::9").unwrap();
        db.save_facts(
            id,
            &serde_json::json!({"ipv4": "10.0.0.5", "ipv6": "fd00::5"}),
            "203.0.113.9",
            "203.0.113.9",
        )
        .unwrap();
        let stored = db.node(id).unwrap().unwrap();
        assert_eq!((stored.ip.as_str(), stored.ip_other.as_str()), ("203.0.113.9", "2001:db8:1::9"));
    }

    /// A correction must survive the node's return. `all_traffic` gates the month
    /// figures on the period they were written for, and `accumulate` restarts the
    /// counter when the stored period is stale, so a correction left under the
    /// previous period would read as zero and then be discarded.
    #[test]
    fn a_month_correction_is_stamped_with_the_period_it_was_made_in() {
        let db = db();
        let id = node(&db, 1);
        db.accumulate(id, "boot-a", (0, 0), Local::now(), None).unwrap();
        // A node silent since before its reset day still holds the old period.
        db.conn().execute("UPDATE traffic SET month_start='1999-01-01' WHERE node_id=?1", [id]).unwrap();

        db.set_traffic(
            id,
            &TrafficPatch {
                total_rx: Some(4_000),
                total_tx: Some(2_000),
                month_rx: Some(300),
                month_tx: Some(100),
            },
        )
        .unwrap();
        let t = db.all_traffic().remove(&id).unwrap();
        assert_eq!((t.month_rx, t.month_tx), (300, 100), "the correction reads back as this period's");

        let t = db.accumulate(id, "boot-a", (500, 50), Local::now(), None).unwrap();
        assert_eq!((t.month_rx, t.month_tx), (800, 150), "and the next report adds to it");
        assert_eq!((t.total_rx, t.total_tx), (4_500, 2_050));
    }

    #[test]
    fn accumulate_auto_heals_missing_traffic_row_for_existing_node() {
        let db = db();
        let id = node(&db, 1);
        db.conn().execute("DELETE FROM traffic WHERE node_id = ?1", [id]).unwrap();
        assert!(!db.all_traffic().contains_key(&id));

        // First report after healing establishes the baseline with zero deltas.
        let t = db.accumulate(id, "boot-a", (1_000, 500), Local::now(), None).unwrap();
        assert_eq!((t.total_rx, t.total_tx, t.month_rx, t.month_tx, t.day_rx, t.day_tx), (0, 0, 0, 0, 0, 0));

        // Subsequent reports under the same boot accumulate deltas normally.
        let t = db.accumulate(id, "boot-a", (3_500, 1_200), Local::now(), None).unwrap();
        assert_eq!(
            (t.total_rx, t.total_tx, t.month_rx, t.month_tx, t.day_rx, t.day_tx),
            (2_500, 700, 2_500, 700, 2_500, 700)
        );
        let stored = db.all_traffic().remove(&id).unwrap();
        assert_eq!((stored.total_rx, stored.total_tx, stored.month_rx, stored.month_tx), (2_500, 700, 2_500, 700));

        // Manual traffic corrections also heal a missing row for an existing node.
        db.conn().execute("DELETE FROM traffic WHERE node_id = ?1", [id]).unwrap();
        assert!(db
            .set_traffic(id, &TrafficPatch { total_rx: Some(4_000), month_rx: Some(600), ..Default::default() })
            .unwrap());
        let patched = db.all_traffic().remove(&id).unwrap();
        assert_eq!((patched.total_rx, patched.month_rx), (4_000, 600));

        // Unknown / deleted nodes still fail and never get an orphan traffic row.
        let missing = id + 9_999;
        assert!(db.accumulate(missing, "boot-x", (100, 100), Local::now(), None).is_err());
        assert!(!db
            .set_traffic(missing, &TrafficPatch { total_rx: Some(1), ..Default::default() })
            .unwrap());
        let orphan: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM traffic WHERE node_id = ?1", [missing], |r| r.get(0))
            .unwrap();
        assert_eq!(orphan, 0);
    }

    #[test]
    fn partial_edits_keep_other_settings_and_live_counters() {
        let db = db();
        let id = node(&db, 1);
        let patch = |v| serde_json::from_value::<NodePatch>(v).unwrap();
        db.update_node(
            id,
            &patch(serde_json::json!({"public":false,"remark":"private","public_remark":"CN2 GIA","expires_at":"2030-01-01"})),
        )
        .unwrap();
        db.update_node(id, &patch(serde_json::json!({"price":20}))).unwrap();
        let n = db.node(id).unwrap().unwrap();
        assert!(!n.public);
        assert_eq!(n.remark, "private");
        assert_eq!(n.public_remark, "CN2 GIA");
        assert_eq!(n.expires_at.as_deref(), Some("2030-01-01"));
        db.update_node(id, &patch(serde_json::json!({"price":0,"expires_at":null}))).unwrap();
        let n = db.node(id).unwrap().unwrap();
        assert_eq!(n.price, 0.0);
        assert_eq!(n.expires_at, None);

        db.accumulate(id, "boot", (0, 0), Local::now(), None).unwrap();
        db.accumulate(id, "boot", (120_000, 10_000), Local::now(), None).unwrap();
        db.set_traffic(id, &TrafficPatch { month_tx: Some(3_000), ..Default::default() }).unwrap();
        let t = db.all_traffic().remove(&id).unwrap();
        assert_eq!((t.total_rx, t.total_tx, t.month_rx, t.month_tx), (120_000, 10_000, 120_000, 3_000));

        db.update_node(id, &patch(serde_json::json!({"traffic_reset_day":2}))).unwrap();
        db.set_traffic(id, &TrafficPatch { month_rx: Some(7_000), ..Default::default() }).unwrap();
        let t = db.all_traffic().remove(&id).unwrap();
        assert_eq!((t.month_rx, t.month_tx), (7_000, 0));
        // Correcting only a lifetime total cannot revive the previous month's
        // bytes.
        db.conn()
            .execute("UPDATE traffic SET month_start='1999-01-01',month_tx=999 WHERE node_id=?1", [id])
            .unwrap();
        db.set_traffic(id, &TrafficPatch { total_rx: Some(130_000), ..Default::default() }).unwrap();
        assert_eq!(db.all_traffic()[&id].month_tx, 0);
    }

    #[test]
    fn a_token_is_readable_and_rotation_retires_the_old_one() {
        let db = db();
        let id = db.create_node(&Node { name: "n".into(), ..Default::default() }, "first-token").unwrap();

        // Readable, so the panel can display the install command without issuing a
        // new token.
        assert_eq!(db.node(id).unwrap().unwrap().token, "first-token");
        assert_eq!(db.node_by_token("first-token").unwrap(), Some(id));

        db.reset_token(id, "second-token").unwrap();
        assert_eq!(db.node(id).unwrap().unwrap().token, "second-token");
        assert_eq!(db.node_by_token("second-token").unwrap(), Some(id));
        assert_eq!(db.node_by_token("first-token").unwrap(), None, "the old token stops working");
    }

    #[test]
    fn nodes_can_be_reordered_atomically() {
        let db = db();
        let (a, b, c) = (node(&db, 1), node(&db, 1), node(&db, 1));
        let order = || db.nodes().unwrap().iter().map(|n| n.id).collect::<Vec<_>>();
        db.reorder_nodes(&[c, a, b]).unwrap();
        assert_eq!(order(), vec![c, a, b]);

        // Every rejected input leaves the existing order intact. The partial list
        // matters most: a stale tab would otherwise renumber around a node it never
        // saw.
        assert!(db.reorder_nodes(&[a, a, c]).is_err(), "duplicates");
        assert!(db.reorder_nodes(&[a, b]).is_err(), "a node left out");
        assert!(db.reorder_nodes(&[a, b, 9999]).is_err(), "an id that is not a node");
        assert_eq!(order(), vec![c, a, b]);
        // A node added afterwards goes first rather than wherever sort 0
        // places it.
        let d = node(&db, 1);
        assert_eq!(order(), vec![d, c, a, b]);
    }

    #[test]
    fn a_node_entering_a_group_joins_its_block_and_leaves_the_group_order_alone() {
        let db = db();
        let ids: Vec<i64> = (0..6).map(|_| node(&db, 1)).collect();
        let [hk1, hk2, jp, us, x, y] = ids[..] else { unreachable!() };
        db.reorder_nodes(&ids).unwrap();
        let group = |ids: &[i64], name: &str| {
            let patch = NodePatch { group: Some(name.into()), ..Default::default() };
            assert!(db.update_nodes(ids, &patch).unwrap());
        };
        let order = || db.nodes().unwrap().iter().map(|n| n.id).collect::<Vec<_>>();
        group(&[hk1, hk2], "港");
        group(&[jp], "日");
        group(&[us], "美");
        assert_eq!(
            order(),
            vec![x, y, hk1, hk2, jp, us],
            "a new group starts at the end, so its tab comes last"
        );
        db.reorder_nodes(&ids).unwrap();

        // A new node from the top of the list, and two at once in list order.
        let n = node(&db, 1);
        assert_eq!(order()[0], n);
        group(&[n], "港");
        assert_eq!(order(), vec![hk1, hk2, n, jp, us, x, y]);
        group(&[y, x], "日");
        assert_eq!(order(), vec![hk1, hk2, n, jp, x, y, us]);

        // Already in it, or a patch not touching the group: nothing moves.
        db.reorder_nodes(&[n, hk1, hk2, jp, x, y, us]).unwrap();
        group(&[n], "港");
        let name = NodePatch { name: Some("m".into()), ..Default::default() };
        assert!(db.update_node(n, &name).unwrap());
        assert_eq!(order()[0], n);

        // A whole group renamed keeps its place; part of one starts a new group
        // at the end, so its tab comes last.
        group(&[jp, x, y], "东京");
        assert_eq!(order(), vec![n, hk1, hk2, jp, x, y, us]);
        group(&[hk1], "澳");
        assert_eq!(order(), vec![n, hk2, jp, x, y, us, hk1]);

        // Leaving every group moves nothing.
        group(&[jp], "");
        assert_eq!(order(), vec![n, hk2, jp, x, y, us, hk1]);

        // An unknown id still rolls the whole patch back, the move included.
        let patch = NodePatch { group: Some("港".into()), ..Default::default() };
        assert!(!db.update_nodes(&[us, 9999], &patch).unwrap());
        assert_eq!(order(), vec![n, hk2, jp, x, y, us, hk1]);

        // Created in a group, as the API allows: into its rows, not first.
        let made = Node { name: "z".into(), group: "港".into(), ..Default::default() };
        let z = db.create_node(&made, "token-z").unwrap();
        assert_eq!(order(), vec![n, hk2, z, jp, x, y, us, hk1]);
        assert_eq!(db.node(z).unwrap().unwrap().group, "港");
    }

    /// Themes draw probes in the order they first appear in the rows, so the rows
    /// follow the panel's order even when a later probe alone answered in the
    /// window's first bucket.
    #[test]
    fn a_probe_chart_follows_the_panel_order() {
        let db = db();
        let id = node(&db, 1);
        let probe = |name: &str| {
            db.save_ping_task(&PingTask {
                name: name.into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes: vec![id],
                ..Default::default()
            })
            .unwrap()
        };
        let (a, b) = (probe("a"), probe("b"));
        db.reorder_ping_tasks(&[b, a]).unwrap();
        let c = probe("c");
        let listed: Vec<_> = db.ping_tasks().unwrap().iter().map(|t| t.id).collect();
        assert_eq!(listed, vec![b, a, c], "a new probe starts at the end");

        db.insert_pings(id, &[(a, 0, 10), (a, 60, 10), (b, 60, 20), (c, 60, 30)]).unwrap();
        let rows = db.ping_records(id, Span::minutes(0, 60)).unwrap().0;
        let drawn: Vec<_> =
            rows.iter().map(|r| (r["task_id"].as_i64().unwrap(), r["ts"].as_i64().unwrap())).collect();
        assert_eq!(drawn, vec![(b, 60), (a, 0), (a, 60), (c, 60)]);
    }

    /// The hourly tier draws what the minute rows would. At an hour per point
    /// every figure matches; at several hours per point the integer means differ
    /// by the truncation of each hour's, the peaks, ranges and losses still
    /// match, and the probe median is the weighted one, inside its range.
    /// Checked while the last hour is still minute rows and again once folded.
    #[test]
    fn the_hourly_tier_draws_what_the_minute_rows_would() {
        let db = db();
        let id = node(&db, 1);
        let probe = |name: &str| {
            db.save_ping_task(&PingTask {
                id: 0,
                name: name.into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes: vec![id],
                ..Default::default()
            })
            .unwrap()
        };
        let (a, b) = (probe("a"), probe("b"));
        // Six hours whose values vary within each hour, with minutes missing so
        // the hours carry different weights, and a probe that loses rounds.
        let start = 472_224 * 3_600;
        // Per hour, the columns the official themes do not draw, to check the
        // tier keeps them.
        let mut kept: [Vec<[i64; 4]>; 6] = Default::default();
        for m in (0..6 * 60).filter(|m| m % 17 != 3 && !(100..130).contains(m)) {
            let ts = start + m * 60;
            let unreturned = [2_000_000 + m * 331, 10 + m % 4, m % 3, 120 + m % 9];
            kept[(m / 60) as usize].push(unreturned);
            let [swap_used, tcp, udp, procs] = unreturned;
            let sample = serde_json::json!({"cpu": (m % 7) as f64 * 1.5, "mem_used": 1_000_000 + m * 997,
                "disk_used": 5_000_000 + m, "net_rx": 1_000 + m * 13, "net_tx": 500 + m * 7,
                "net_rx_max": 3_000 + m % 50 * 40, "cpu_max": (m % 7) as f64 * 1.5 + (m % 11) as f64,
                "swap_used": swap_used, "tcp": tcp, "udp": udp, "procs": procs});
            db.insert_metric(id, ts, &sample).unwrap();
            db.insert_pings(
                id,
                &[(a, ts + 5, 20 + m % 11), (b, ts + 9, if m % 5 == 0 { -1 } else { 80 + m % 3 })],
            )
            .unwrap();
        }
        let end = start + 6 * 3_600;
        // Another node still reporting after the six hours: an hour folds once
        // a later row is stored.
        let other = node(&db, 2);
        db.insert_metric(other, end, &serde_json::json!({"cpu": 1.0})).unwrap();

        let compare = |step: i64| {
            let hourly = Span { since: start, step, hourly: true };
            let minutes = Span::minutes(start, step);
            let (got, want) = (db.metrics(id, hourly).unwrap(), db.metrics(id, minutes).unwrap());
            assert_eq!(got.len(), want.len());
            for (g, w) in got.iter().zip(&want) {
                assert_eq!(
                    (&g["ts"], &g["net_rx_max"], &g["net_tx_max"], &g["cpu_max"], &g["minutes"]),
                    (&w["ts"], &w["net_rx_max"], &w["net_tx_max"], &w["cpu_max"], &w["minutes"])
                );
                assert!((g["cpu"].as_f64().unwrap() - w["cpu"].as_f64().unwrap()).abs() < 1e-9, "{g} {w}");
                let slack = if step == 3_600 { 0 } else { 1 };
                for key in ["mem_used", "disk_used", "net_rx", "net_tx", "swap_used", "tcp", "udp", "procs"] {
                    let d = g[key].as_i64().unwrap() - w[key].as_i64().unwrap();
                    assert!(d.abs() <= slack, "{key} at {step}s: {g} {w}");
                }
            }
            let ((got, got_loss), (want, want_loss)) =
                (db.ping_records(id, hourly).unwrap(), db.ping_records(id, minutes).unwrap());
            assert_eq!(got_loss, want_loss, "the window's loss is exact");
            assert_eq!(got.len(), want.len());
            for (g, w) in got.iter().zip(&want) {
                if step == 3_600 {
                    assert_eq!(g, w);
                } else {
                    assert_eq!((&g["ts"], &g["band"], &g["loss"]), (&w["ts"], &w["band"], &w["loss"]));
                    let median = g["latency"].as_i64().unwrap();
                    let band = g["band"].as_array().map(|b| (b[0].as_i64().unwrap(), b[1].as_i64().unwrap()));
                    assert!(band.is_none_or(|(lo, hi)| (lo..=hi).contains(&median)), "{g}");
                }
            }
        };

        // An hour's median stands for each of its answers: one hour of a single
        // 10 ms answer and one of three at 20 ms are four answers, median 20.
        let mut t = Tally::default();
        t.add(Sample { answered: 1, lost: 0, median: Some(10), lo: Some(10), hi: Some(10) });
        t.add(Sample { answered: 3, lost: 2, median: Some(20), lo: Some(15), hi: Some(40) });
        assert_eq!((t.median(), t.answered(), t.lo, t.hi), (Some(20), 4, Some(10), Some(40)));

        // The last hour waits out the lateness allowance and is read from its
        // minute rows meanwhile.
        assert_eq!(db.roll_up(end + LATE - 1, 365).unwrap(), 5);
        compare(3_600);
        compare(7_200);
        assert_eq!(db.roll_up(end + LATE, 365).unwrap(), 1);
        compare(3_600);
        compare(7_200);

        // Against the fixture itself, as the comparison above would pass two
        // tiers wrong in the same way: every minute counted once, the peak the
        // busiest minute reached.
        let points = db.metrics(id, Span { since: start, step: 7_200, hourly: true }).unwrap();
        let held: usize = kept.iter().map(Vec::len).sum();
        assert_eq!(points.iter().map(|p| p["minutes"].as_i64().unwrap()).sum::<i64>(), held as i64);
        assert_eq!(points.iter().map(|p| p["cpu_max"].as_f64().unwrap()).fold(0.0, f64::max), 9.0 + 10.0);
        // The columns the official themes do not draw are kept as each hour's mean,
        // swap truncated like the other bytes and the counts rounded.
        let stored: Vec<[i64; 4]> = db
            .conn()
            .prepare("SELECT swap_used, tcp, udp, procs FROM metric_hour WHERE node_id=?1 ORDER BY ts")
            .unwrap()
            .query_map([id], |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?]))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let means: Vec<[i64; 4]> = kept
            .iter()
            .map(|hour| {
                let mean = |i: usize| hour.iter().map(|v| v[i]).sum::<i64>() as f64 / hour.len() as f64;
                [mean(0) as i64, mean(1).round() as i64, mean(2).round() as i64, mean(3).round() as i64]
            })
            .collect();
        assert_eq!(stored, means);
    }

    /// A backup from before the hourly tier lacks its tables. It must still pass
    /// every gate, and come out of the restore with the tables a fresh file has.
    #[test]
    fn a_backup_from_before_the_hourly_tier_restores() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        let old = format!("{}.copy", scratch.0);
        release_file(&old);
        db.check_backup(&old).unwrap();
        db.restore_from(&old).unwrap();
        let now = Utc::now().timestamp();
        let hour = (now - 3 * 3_600).div_euclid(3_600) * 3_600;
        db.insert_metric(1, hour, &serde_json::json!({"cpu": 1.0})).unwrap();
        db.roll_up(now, 1).unwrap();
        let span = Span { since: hour, step: 3_600, hourly: true };
        assert_eq!(db.metrics(1, span).unwrap().len(), 1, "the restored file folds and answers");
    }

    #[test]
    fn a_clock_running_fast_leaves_no_gap_in_the_hourly_tier() {
        // The hub restarts at `t` on a clock 8 hours fast, then NTP corrects
        // it and the agents report for 12 hours, folded on the hour: once with
        // ten hours of history before the restart, once on a fresh install.
        let t = 472_224 * 3_600;
        for history in [10, 0] {
            let db = db();
            let id = node(&db, 1);
            let row = |ts: i64| db.insert_metric(id, ts, &serde_json::json!({"cpu": 5.0})).unwrap();
            let watermark = || rolled(&db.conn()).unwrap();
            (0..history * 60).for_each(|m| row(t - history * 3_600 + m * 60));
            if history > 0 {
                db.roll_up(t, 30).unwrap();
            }
            // On a fresh install this is the first pass, with no rows yet.
            db.roll_up(t + 8 * 3_600, 30).unwrap();
            assert!(watermark().is_none_or(|w| w <= t), "{history}: folded no hour ahead of the rows");
            for m in 0..12 * 60 {
                row(t + m * 60);
                if m % 60 == 59 {
                    db.roll_up(t + m * 60 + 60, 30).unwrap();
                }
            }
            let since = t - history.min(3) * 3_600;
            let wide = db.metrics(id, Span { since, step: 3_600, hourly: true }).unwrap();
            let drawn: Vec<(i64, i64)> =
                wide.iter().map(|p| (p["ts"].as_i64().unwrap(), p["minutes"].as_i64().unwrap())).collect();
            let want: Vec<(i64, i64)> = (-history.min(3)..12).map(|h| (t + h * 3_600, 60)).collect();
            assert_eq!(drawn, want, "{history}: every hour drawn whole");
            let folded: i64 = db
                .conn()
                .query_row("SELECT count(*) FROM metric_hour WHERE ts >= ?1", [t], |r| r.get(0))
                .unwrap();
            assert_eq!(folded, 10, "{history}: the hours after the restart are in the tier");

            // A clock far behind moves nothing back.
            let held = watermark();
            assert_eq!(db.roll_up(0, 30).unwrap(), 0);
            assert_eq!(watermark(), held);
        }
    }

    /// A fleet silent for months resumes in a step per stretch of empty hours,
    /// not a transaction per hour it missed.
    #[test]
    fn a_long_silence_is_crossed_in_one_step() {
        let db = db();
        let id = node(&db, 1);
        let t = 472_224 * 3_600;
        (0..60).for_each(|m| {
            db.insert_metric(id, t - 3_600 + m * 60, &serde_json::json!({"cpu": 1.0})).unwrap()
        });
        let back = t + 100 * 86_400;
        (0..120).for_each(|m| db.insert_metric(id, back + m * 60, &serde_json::json!({"cpu": 2.0})).unwrap());
        // The hour before the silence, the silence itself, the first hour back.
        assert_eq!(db.roll_up(back + 2 * 3_600 + LATE, 365).unwrap(), 3);
        let hours: Vec<i64> = db
            .conn()
            .prepare("SELECT ts FROM metric_hour ORDER BY ts")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(hours, [t - 3_600, back]);
        assert_eq!(rolled(&db.conn()).unwrap(), Some(back + 3_600));
    }

    #[test]
    fn prune_drops_history_but_never_traffic_totals() {
        let db = db();
        let id = node(&db, 1);
        db.accumulate(id, "b", (100, 100), Local::now(), None).unwrap();
        db.accumulate(id, "b", (900, 900), Local::now(), None).unwrap();
        let old = Utc::now().timestamp() - 40 * 86_400;
        db.insert_metric(id, old, &serde_json::json!({"cpu": 1.0})).unwrap();
        db.insert_metric(id, Utc::now().timestamp(), &serde_json::json!({"cpu": 2.0})).unwrap();
        let detailed = Utc::now().timestamp() / 60 * 60 - 6 * 86_400;
        db.insert_metric(id, detailed, &serde_json::json!({"cpu": 3.0})).unwrap();

        db.prune(30).unwrap();
        assert_eq!(db.metrics(id, Span::minutes(0, 60)).unwrap().len(), 3, "unfolded minutes are kept");
        db.roll_up(Utc::now().timestamp(), 30).unwrap();
        db.prune(30).unwrap();
        assert_eq!(db.metrics(id, Span::minutes(0, 60)).unwrap().len(), 2);
        let kept: i64 = db
            .conn()
            .query_row("SELECT count(*) FROM metric WHERE ts = ?1", [detailed], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, 1, "a folded minute within the week of detail stays");
        assert_eq!(db.all_traffic()[&id].total_rx, 800);
    }

    /// The rekeying in `migrate_to_1`: rows must survive it, and the chart's
    /// query must emerge able to seek. A migration that leaves every row on the
    /// old key fails silently, and stays silent while the query it exists for
    /// scans a node's entire history.
    #[test]
    fn rekeying_ping_record_keeps_the_rows_and_lets_the_chart_query_seek() {
        let scratch = Scratch::new();
        let path = &scratch.0;

        // A database as an older hub left it.
        let old = Connection::open(path).unwrap();
        old.execute_batch(
            "CREATE TABLE ping_record (
               node_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
               ts INTEGER NOT NULL, latency INTEGER NOT NULL,
               PRIMARY KEY (node_id, task_id, ts)
             ) WITHOUT ROWID;
             INSERT INTO ping_record VALUES (1,7,100,12),(1,8,100,34),(1,7,200,56),(2,7,100,78);",
        )
        .unwrap();
        drop(old);

        let db = Db::open(path).unwrap();
        let conn = db.conn();
        let rows: Vec<(i64, i64, i64, i64)> = conn
            .prepare("SELECT node_id, task_id, ts, latency FROM ping_record ORDER BY node_id, ts, task_id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(rows, vec![(1, 7, 100, 12), (1, 8, 100, 34), (1, 7, 200, 56), (2, 7, 100, 78)]);

        // Without the timestamp second in the key the plan stops at `node_id=?`
        // and scans everything beneath it, and the fold in `ping_records` requires
        // rows in time order, which only the seek provides without a sorter.
        let plan: String = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {PING_ROWS}"))
            .unwrap()
            .query_map(params![1, 0, 60], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join(" | ");
        assert!(plan.contains("node_id=? AND ts>?"), "the window has to be a seek, not a scan: {plan}");
        assert!(!plan.contains("ORDER BY"), "the time order has to come off the key, not a sorter: {plan}");

        // Opening again must not rebuild a table that is already correct.
        drop(conn);
        drop(db);
        assert!(Db::open(path).is_ok());
    }

    /// Every row of every table, comparable across two opens of one file. A
    /// table the file does not have yet holds no rows: the hourly tables are
    /// created by `SCHEMA` before the migrations run, so a failed upgrade leaves
    /// them behind, empty.
    fn dump(conn: &Connection) -> Vec<String> {
        let mut rows = Vec::new();
        for table in TABLES {
            let Ok(mut stmt) = conn.prepare(&format!("SELECT * FROM {table}")) else { continue };
            let width = stmt.column_count();
            let read =
                |r: &rusqlite::Row| (0..width).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect();
            let mut found: Vec<String> = stmt
                .query_map([], |r| read(r))
                .unwrap()
                .map(|row: rusqlite::Result<Vec<_>>| format!("{table} {:?}", row.unwrap()))
                .collect();
            found.sort();
            rows.extend(found);
        }
        rows
    }

    /// A file as the oldest release left it, one row in every table.
    fn release_file(path: &str) {
        let old = Connection::open(path).unwrap();
        old.execute_batch(include_str!("testdata/schema-v1.0.0.sql")).unwrap();
        old.execute_batch(
            "INSERT INTO setting VALUES ('site', 'https://hub.example.com');
             INSERT INTO node (id, name, token, ip, country, created_at)
               VALUES (1, 'n', 't', '198.51.100.4', 'US', 1);
             INSERT INTO traffic (node_id, total_rx) VALUES (1, 5000);
             INSERT INTO metric VALUES (1, 60, 12.5, 100, 0, 0, 0, 0, 0, 0, 0);
             INSERT INTO ping_task (id, name, target) VALUES (1, 'cm', '1.1.1.1:443');
             INSERT INTO ping_node VALUES (1, 1);
             INSERT INTO ping_record VALUES (1, 1, 60, 42);
             INSERT INTO session VALUES ('h', 9999999999);
             PRAGMA user_version = 3;",
        )
        .unwrap();
    }

    /// v1.0.0's schema, opened by this build through the startup path. Fails on
    /// a column `SCHEMA` gained without a migration or the reverse, on an index
    /// in `SCHEMA` over a column only a migration adds, and on a migration that
    /// changes the data when it runs a second time.
    #[test]
    fn an_upgraded_release_matches_a_fresh_database() {
        let scratch = Scratch::new();
        release_file(&scratch.0);
        let db = Db::open(&scratch.0).unwrap();
        let fresh = Db::open(":memory:").unwrap();
        for table in TABLES {
            assert_eq!(
                columns_of(&db.conn(), table).unwrap(),
                columns_of(&fresh.conn(), table).unwrap(),
                "{table}"
            );
        }
        let upgraded = dump(&db.conn());
        // One row per table, plus the id high marks `open` records.
        assert_eq!(
            upgraded.len(),
            TABLES.len() - ADDED_TABLES.len() + ID_TABLES.len(),
            "every row survives: {upgraded:#?}"
        );

        // An earlier build opening the file stamps its own version, so the next
        // upgrade runs every migration again.
        db.conn().execute_batch("PRAGMA user_version = 3").unwrap();
        drop(db);
        let db = Db::open(&scratch.0).unwrap();
        assert_eq!(dump(&db.conn()), upgraded, "a second run changes nothing");
        let version: i64 = db.conn().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    /// The trigger fails the UPDATE in `migrate_to_5` after `migrate_to_4` has
    /// added its columns: a failure part-way through an upgrade.
    #[test]
    fn a_failed_upgrade_leaves_the_file_as_it_was() {
        let scratch = Scratch::new();
        release_file(&scratch.0);
        let state = |c: &Connection| {
            let version: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
            (version, columns_of(c, "node").unwrap(), dump(c))
        };
        let before = {
            let c = Connection::open(&scratch.0).unwrap();
            c.execute_batch(
                "CREATE TRIGGER fail BEFORE UPDATE ON node BEGIN SELECT RAISE(ABORT, 'disk full'); END",
            )
            .unwrap();
            state(&c)
        };
        assert!(Db::open(&scratch.0).is_err());
        assert_eq!(state(&Connection::open(&scratch.0).unwrap()), before, "no step of the upgrade remains");
    }

    /// Dropping `metric.load1` under a database in service. The column is
    /// `NOT NULL` with no default, so a migration that silently failed to run
    /// would not merely leave a stale column: it would prevent every history row
    /// from being written.
    #[test]
    fn dropping_load1_keeps_the_history_and_lets_new_rows_in() {
        let scratch = Scratch::new();
        let path = &scratch.0;

        // A database as a hub predating this build left it: one metric row
        // carrying a load average, stamped with the schema version of the time.
        let old = Connection::open(path).unwrap();
        old.execute_batch(
            "CREATE TABLE metric (
               node_id INTEGER NOT NULL, ts INTEGER NOT NULL,
               cpu REAL NOT NULL, load1 REAL NOT NULL,
               mem_used INTEGER NOT NULL, swap_used INTEGER NOT NULL, disk_used INTEGER NOT NULL,
               net_rx INTEGER NOT NULL, net_tx INTEGER NOT NULL,
               tcp INTEGER NOT NULL, udp INTEGER NOT NULL, procs INTEGER NOT NULL,
               PRIMARY KEY (node_id, ts)
             ) WITHOUT ROWID;
             INSERT INTO metric VALUES (1,60,12.5,0.75,100,0,0,0,0,0,0,0);
             PRAGMA user_version = 1;",
        )
        .unwrap();
        drop(old);

        let db = Db::open(path).unwrap();
        assert!(!schema_mentions(&db.conn(), "metric", "load1").unwrap(), "the column has to be gone");
        // The row remains, along with everything else it carried.
        let kept = &db.metrics(1, Span::minutes(0, 60)).unwrap()[0];
        assert_eq!((kept["ts"].as_i64(), kept["cpu"].as_f64()), (Some(60), Some(12.5)));
        // The shape this build inserts now fits the table.
        db.insert_metric(1, 120, &serde_json::json!({"cpu": 2.0, "load": [0.5, 0.4, 0.3]})).unwrap();
        assert_eq!(db.metrics(1, Span::minutes(0, 60)).unwrap().len(), 2);

        // Opening again must not attempt to drop a column already removed.
        drop(db);
        assert!(Db::open(path).is_ok());
    }

    /// Removing a node from a probe must remove the probe from that node's chart.
    /// `ping_record` carries no foreign key to the assignment that produced it, so
    /// the rows outlive it until retention; the window query is what must stop
    /// drawing them, and immediately rather than at the next hourly sweep.
    #[test]
    fn a_probe_taken_off_a_node_stops_appearing_in_its_history() {
        let db = db();
        let id = node(&db, 1);
        let probe = |nodes: Vec<i64>, task| {
            db.save_ping_task(&PingTask {
                id: task,
                name: "cm".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes,
                ..Default::default()
            })
            .unwrap()
        };
        let task = probe(vec![id], 0);
        db.insert_pings(id, &[(task, 100, 42)]).unwrap();
        assert_eq!(db.ping_records(id, Span::minutes(0, 60)).unwrap().0.len(), 1, "an assigned probe draws");

        probe(vec![], task);
        assert!(
            db.ping_records(id, Span::minutes(0, 60)).unwrap().0.is_empty(),
            "an unassigned one does not"
        );

        // The rows remain: reassigning restores the history rather than starting
        // over.
        probe(vec![id], task);
        assert_eq!(
            db.ping_records(id, Span::minutes(0, 60)).unwrap().0.len(),
            1,
            "and it comes back with its history"
        );

        // The names accompany those samples and follow the same filter: a probe
        // name is operator-supplied text that routinely carries a hostname or a
        // customer.
        assert_eq!(db.ping_task_names(id).unwrap()[&task.to_string()], "cm");
        let other = node(&db, 1);
        assert!(
            db.ping_task_names(other).unwrap().as_object().is_some_and(|m| m.is_empty()),
            "a node the probe was never assigned to must not learn its name"
        );
    }

    #[test]
    fn ping_tasks_round_trip_with_their_node_assignments() {
        let db = db();
        let (a, b) = (node(&db, 1), node(&db, 1));
        let id = db
            .save_ping_task(&PingTask {
                id: 0,
                name: "cf".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes: vec![a, b],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(db.ping_tasks_for(a).unwrap().len(), 1);

        // Reassigning to one node must drop the other's copy.
        db.save_ping_task(&PingTask {
            id,
            name: "cf".into(),
            target: "1.1.1.1:443".into(),
            interval: 30,
            nodes: vec![a],
            ..Default::default()
        })
        .unwrap();
        assert_eq!(db.ping_tasks_for(b).unwrap().len(), 0);
        assert_eq!(db.ping_tasks().unwrap()[0].interval, 30);
    }

    #[test]
    fn an_auto_joining_probe_is_assigned_to_nodes_created_after_it() {
        let db = db();
        let existing = node(&db, 1);
        let probe = |auto_join| PingTask {
            id: 0,
            name: "p".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            nodes: vec![],
            auto_join,
            ..Default::default()
        };
        let joining = db.save_ping_task(&probe(true)).unwrap();
        db.save_ping_task(&probe(false)).unwrap();
        assert!(db.ping_tasks_for(existing).unwrap().is_empty(), "existing nodes follow the list alone");

        let added = node(&db, 1);
        let assigned: Vec<i64> =
            db.ping_tasks_for(added).unwrap().iter().map(|t| t["id"].as_i64().unwrap()).collect();
        assert_eq!(assigned, [joining]);
        assert!(db.ping_tasks().unwrap()[0].auto_join);

        // A new node takes every auto-joining probe at once, so their count is
        // held to what one agent runs.
        for _ in 1..Db::MAX_PROBES_PER_NODE {
            db.save_ping_task(&probe(true)).unwrap();
        }
        assert!(db.save_ping_task(&probe(true)).is_err());
        assert_eq!(db.ping_tasks().unwrap().len() as i64, Db::MAX_PROBES_PER_NODE + 1);
    }

    /// The editor's list is a snapshot, while `create_node` assigns auto-joining
    /// probes whenever a node registers.
    #[test]
    fn an_edit_applies_only_the_assignments_it_changed() {
        let db = db();
        let (a, b) = (node(&db, 1), node(&db, 1));
        let save = |id, nodes: Vec<i64>, base: Vec<i64>| {
            db.save_ping_task(&PingTask {
                id,
                name: "p".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes,
                auto_join: true,
                base: Some(base),
                ..Default::default()
            })
        };
        let assigned = |id| {
            let mut nodes = db.ping_tasks().unwrap().into_iter().find(|t| t.id == id).unwrap().nodes;
            nodes.sort_unstable();
            nodes
        };
        let id = save(0, vec![a], vec![]).unwrap();
        let joined = node(&db, 1);

        // Opened before `joined` existed, so it is in neither list and stays.
        save(id, vec![a, b], vec![a]).unwrap();
        assert_eq!(assigned(id), [a, b, joined]);
        save(id, vec![b], vec![a, b]).unwrap();
        assert_eq!(assigned(id), [b, joined]);

        // Ticked after joining on its own: already assigned, not an error.
        save(id, vec![b, joined], vec![b]).unwrap();
        assert_eq!(assigned(id), [b, joined]);
        // OR IGNORE leaves the foreign key in force.
        assert!(save(id, vec![b, joined, 9999], vec![b, joined]).is_err(), "an id that is not a node");
        assert_eq!(assigned(id), [b, joined]);

        // A node deleted since the editor opened is in both lists and untouched.
        db.delete_node(b).unwrap();
        save(id, vec![b, joined], vec![b, joined]).unwrap();

        db.delete_ping_task(id).unwrap();
        assert!(save(id, vec![], vec![]).is_err(), "a deleted probe is not reported as saved");
        assert!(db.ping_tasks().unwrap().is_empty());
    }

    /// The node-side editor sends its ticks and what it opened with; only the
    /// difference is written.
    #[test]
    fn a_node_edit_applies_only_the_probes_it_changed() {
        let db = db();
        let (a, other) = (node(&db, 1), node(&db, 1));
        let probe = |db: &Db, nodes| {
            db.save_ping_task(&PingTask {
                name: "p".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes,
                ..Default::default()
            })
            .unwrap()
        };
        let (kept, dropped, added, elsewhere) =
            (probe(&db, vec![a]), probe(&db, vec![a, other]), probe(&db, vec![]), probe(&db, vec![]));
        // Assigned from the probe's side while this node's editor was open.
        db.save_ping_task(&PingTask {
            id: elsewhere,
            name: "p".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            nodes: vec![a],
            base: Some(vec![]),
            ..Default::default()
        })
        .unwrap();

        assert!(db.set_node_ping_tasks(a, &[kept, added], &[kept, dropped]).unwrap());
        let ids =
            |n| db.ping_tasks_for(n).unwrap().iter().map(|t| t["id"].as_i64().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids(a), [kept, added, elsewhere]);
        assert_eq!(ids(other), [dropped], "an assignment on another node is unchanged");

        assert!(!db.set_node_ping_tasks(a + 100, &[kept], &[]).unwrap());
        db.delete_ping_task(added).unwrap();
        assert!(db.set_node_ping_tasks(other, &[added], &[]).is_err(), "a deleted probe is refused");
        let many: Vec<i64> = (0..Db::MAX_PROBES_PER_NODE).map(|_| probe(&db, vec![])).collect();
        assert!(db.set_node_ping_tasks(other, &many, &[]).is_err(), "65 probes on one node");
        assert_eq!(ids(other), [dropped], "a refusal writes nothing");

        // Over the limit by another route: editing a different node still saves.
        for task in &many {
            db.conn()
                .execute("INSERT INTO ping_node (task_id, node_id) VALUES (?1,?2)", params![task, other])
                .unwrap();
        }
        assert!(db.set_node_ping_tasks(a, &[kept], &[kept, added]).unwrap());
    }

    /// The agent caps the probe list it will run and drops the remainder with
    /// nothing but a line in its own journal. The hub knows the total, so the hub
    /// issues the refusal; otherwise the panel lists probes that never ran and
    /// charts that stay empty, with the only record on the node.
    #[test]
    fn a_node_cannot_be_given_more_probes_than_the_agent_will_run() {
        let db = db();
        let id = node(&db, 1);
        let save = |task: i64, nodes: Vec<i64>| {
            db.save_ping_task(&PingTask {
                id: task,
                name: "p".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes,
                ..Default::default()
            })
        };
        for _ in 0..Db::MAX_PROBES_PER_NODE {
            save(0, vec![id]).unwrap();
        }
        assert_eq!(db.ping_tasks_for(id).unwrap().len() as i64, Db::MAX_PROBES_PER_NODE);

        let refused = save(0, vec![id]).expect_err("one past the cap must be refused");
        assert!(refused.to_string().contains("探测任务"), "{refused}");
        // Rolled back entirely: the probe must not survive its assignment being
        // rejected, or the panel accumulates one that never runs.
        assert_eq!(db.ping_tasks().unwrap().len() as i64, Db::MAX_PROBES_PER_NODE);
        assert_eq!(db.ping_tasks_for(id).unwrap().len() as i64, Db::MAX_PROBES_PER_NODE);

        // Editing an existing probe does not count as adding one.
        let first = db.ping_tasks().unwrap()[0].id;
        save(first, vec![id]).expect("an existing probe can still be edited at the cap");
    }

    #[test]
    fn v16_metrics_sla_bars_latency_matrix_and_memory_caches_work() {
        let db = db();
        let pub_node = db
            .create_node(&Node { name: "hk".into(), public: true, country: "HK".into(), ..Default::default() }, "t1")
            .unwrap();
        let priv_node = db
            .create_node(&Node { name: "priv".into(), public: false, country: "US".into(), ..Default::default() }, "t2")
            .unwrap();
        let fresh_node = db
            .create_node(&Node { name: "fresh".into(), public: true, ..Default::default() }, "t3")
            .unwrap();

        let now = utc("2026-12-01 12:00:00");
        let now_ts = now.timestamp();
        let start_hour = (now_ts - 3 * 3_600).div_euclid(3_600) * 3_600;
        db.conn()
            .execute("UPDATE node SET created_at = ?1 WHERE id = ?2", params![start_hour, pub_node])
            .unwrap();
        for m in 0..180 {
            let sample = serde_json::json!({
                "cpu": 10.0,
                "cpu_steal": 1.5,
                "temp": 52.0,
                "disk_read": 4096,
                "disk_write": 8192,
                "mem_used": 1000,
            });
            db.insert_metric(pub_node, start_hour + m * 60, &sample).unwrap();
        }
        db.roll_up(now_ts, 30).unwrap();
        let pts = db.metrics(pub_node, Span { since: start_hour, step: 3_600, hourly: true }).unwrap();
        assert_eq!(pts.len(), 3);
        assert_eq!(pts[0]["disk_read"], 4096);
        assert_eq!(pts[0]["disk_write"], 8192);
        assert!((pts[0]["temp"].as_f64().unwrap() - 52.0).abs() < 1e-6);
        assert!((pts[0]["cpu_steal"].as_f64().unwrap() - 1.5).abs() < 1e-6);

        let zone = Zone::parse("UTC").unwrap();
        let sla = db.sla_summary(now, &zone).unwrap();
        assert_eq!(sla[&fresh_node], (None, None));
        let (pct, bars) = sla[&pub_node];
        assert_eq!(pct, Some(100.0));
        let bars = bars.unwrap();
        assert!(bars[..29].iter().all(|&b| b == 255), "days before creation are 255");
        assert_eq!(bars[29], 100, "today is 100%");

        let http_task = db
            .save_ping_task(&PingTask {
                name: "blog".into(),
                target: "https://example.com/health".into(),
                interval: 60,
                kind: "http".into(),
                expect_code: 200,
                expect_keyword: "ok".into(),
                nodes: vec![pub_node],
                ..Default::default()
            })
            .unwrap();
        let priv_task = db
            .save_ping_task(&PingTask {
                name: "secret-internal".into(),
                target: "10.0.0.1:443".into(),
                interval: 60,
                nodes: vec![priv_node],
                ..Default::default()
            })
            .unwrap();
        db.update_ping_task_meta(pub_node, http_task, Some(200), Some(21), Some(4)).unwrap();
        db.insert_pings(
            pub_node,
            &[(http_task, now_ts - 60, 10), (http_task, now_ts - 30, 20), (http_task, now_ts - 10, -1)],
        )
        .unwrap();
        db.insert_pings(priv_node, &[(priv_task, now_ts - 30, 5)]).unwrap();

        let pub_matrix = db.latency_matrix(24, false, now_ts).unwrap();
        assert_eq!(pub_matrix["nodes"].as_array().unwrap().len(), 2, "only public nodes");
        assert_eq!(pub_matrix["tasks"].as_array().unwrap().len(), 1, "private-only probe hidden");
        assert!(pub_matrix["tasks"][0].get("target").is_none(), "target never exposed");
        assert_eq!(pub_matrix["tasks"][0]["last_status"], 200);
        assert_eq!(pub_matrix["tasks"][0]["last_cert_days"], 21);
        assert_eq!(pub_matrix["tasks"][0]["last_jitter"], 4);
        assert_eq!(pub_matrix["cells"].as_array().unwrap().len(), 1);
        assert_eq!(pub_matrix["cells"][0]["samples"], 3);
        assert_eq!(pub_matrix["cells"][0]["median_ms"], 15.0);
        assert_eq!(pub_matrix["cells"][0]["loss_pct"], 33.33);
        assert_eq!(pub_matrix["cells"][0]["jitter"], 10);
        let hk_row = pub_matrix["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == pub_node)
            .unwrap();
        assert_eq!(hk_row["cells"][http_task.to_string()]["jitter"], 10);

        let loss = db.recent_ping_loss(&[pub_node], now_ts).unwrap();
        assert!((loss[&pub_node].1 - 100.0 / 3.0).abs() < 0.01);
    }

    #[test]
    fn v17_mute_until_notify_channels_and_passkeys_round_trip() {
        let db = db();
        let node_id = db
            .create_node(&Node { name: "tokyo".into(), mute_until: 1_900_000_000, ..Default::default() }, "tok")
            .unwrap();
        assert_eq!(db.node(node_id).unwrap().unwrap().mute_until, 1_900_000_000);
        db.update_node(node_id, &NodePatch { mute_until: Some(0), ..Default::default() }).unwrap();
        assert_eq!(db.node(node_id).unwrap().unwrap().mute_until, 0);

        let ch_id = db
            .create_notify_channel(&NotifyChannelInput {
                name: "飞书主力群".into(),
                kind: "feishu".into(),
                target: "https://open.feishu.cn/open-apis/bot/v2/hook/abc".into(),
                secret: "sec-123".into(),
                clear_secret: false,
                groups: "亚太主力".into(),
                events: "offline,hardware".into(),
                enabled: true,
            })
            .unwrap();
        assert_eq!(db.notify_channel(ch_id).unwrap().unwrap().secret, "sec-123");
        // Empty secret without clear_secret preserves the stored secret.
        assert!(
            db.update_notify_channel(
                ch_id,
                &NotifyChannelInput {
                    name: "飞书主力群-改".into(),
                    kind: "feishu".into(),
                    target: "https://open.feishu.cn/open-apis/bot/v2/hook/abc".into(),
                    secret: String::new(),
                    clear_secret: false,
                    groups: String::new(),
                    events: String::new(),
                    enabled: false,
                },
            )
            .unwrap()
        );
        let updated = db.notify_channel(ch_id).unwrap().unwrap();
        assert_eq!(updated.secret, "sec-123");
        assert!(!updated.enabled);
        // clear_secret = true wipes the secret.
        assert!(
            db.update_notify_channel(
                ch_id,
                &NotifyChannelInput {
                    name: "飞书主力群-改".into(),
                    kind: "feishu".into(),
                    target: "https://open.feishu.cn/open-apis/bot/v2/hook/abc".into(),
                    secret: String::new(),
                    clear_secret: true,
                    groups: String::new(),
                    events: String::new(),
                    enabled: true,
                },
            )
            .unwrap()
        );
        assert_eq!(db.notify_channel(ch_id).unwrap().unwrap().secret, "");
        assert!(db.delete_notify_channel(ch_id).unwrap());
        assert!(db.notify_channels().unwrap().is_empty());

        assert!(!db.has_passkeys());
        let pk_id = db.insert_passkey("MacBook TouchID", "cred-b64url", -7, &[4u8; 65], 1).unwrap();
        assert!(db.has_passkeys());
        assert_eq!(db.passkey_cred_ids().unwrap(), vec!["cred-b64url".to_owned()]);
        let rec = db.passkey_by_cred_id("cred-b64url").unwrap().unwrap();
        assert_eq!((rec.id, rec.alg, rec.sign_count, rec.public_key.len()), (pk_id, -7, 1, 65));
        db.touch_passkey(pk_id, 5, 1_800_000_000).unwrap();
        assert_eq!(db.passkeys().unwrap()[0].last_used, 1_800_000_000);
        assert_eq!(db.passkey_by_cred_id("cred-b64url").unwrap().unwrap().sign_count, 5);
        assert!(db.delete_passkey(pk_id).unwrap());
        assert!(!db.has_passkeys());
    }

    #[test]
    fn v18_envelope_encryption_token_hash_logs_status_pages_incidents_and_api_keys_work() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();

        let id = db
            .create_node(
                &Node {
                    name: "sg-edge".into(),
                    watch_targets: "systemd:nginx,port:443".into(),
                    probe_extra: 3,
                    ..Default::default()
                },
                "raw-agent-secret-token",
            )
            .unwrap();
        assert_eq!(db.node_by_token("raw-agent-secret-token").unwrap(), Some(id));
        assert_eq!(db.node_by_token("wrong-token").unwrap(), None);
        let loaded = db.node(id).unwrap().unwrap();
        assert_eq!(loaded.token, "raw-agent-secret-token");
        assert_eq!(loaded.watch_targets, "systemd:nginx,port:443");
        assert_eq!(loaded.probe_extra, 3);

        // Raw SQLite row holds zero plaintext tokens or credentials.
        db.set("totp_secret", "JBSWY3DPEHPK3PXP").unwrap();
        db.set("notify_telegram_token", "12345:AAH-bot-secret").unwrap();
        let ch_id = db
            .create_notify_channel(&NotifyChannelInput {
                name: "Webhook".into(),
                kind: "webhook".into(),
                target: "https://hooks.example.com/secret-hook".into(),
                secret: "hmac-signing-key".into(),
                clear_secret: false,
                groups: String::new(),
                events: String::new(),
                enabled: true,
            })
            .unwrap();
        {
            let conn = db.conn();
            let (raw_tok, tok_hash): (String, String) = conn
                .query_row("SELECT token, token_hash FROM node WHERE id = ?1", [id], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .unwrap();
            assert!(raw_tok.starts_with(ENC_PREFIX), "node.token must be sealed at rest: {raw_tok}");
            assert!(!raw_tok.contains("raw-agent-secret-token"));
            assert_eq!(tok_hash, sha256_hex("raw-agent-secret-token"));

            let raw_totp: String = conn
                .query_row("SELECT value FROM setting WHERE key = 'totp_secret'", [], |r| r.get(0))
                .unwrap();
            assert!(raw_totp.starts_with(ENC_PREFIX));
            assert_eq!(db.get("totp_secret").as_deref(), Some("JBSWY3DPEHPK3PXP"));

            let (raw_target, raw_secret): (String, String) = conn
                .query_row(
                    "SELECT target, secret FROM notify_channel WHERE id = ?1",
                    [ch_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert!(raw_target.starts_with(ENC_PREFIX));
            assert!(raw_secret.starts_with(ENC_PREFIX));
        }

        // Re-opening from disk decrypts settings, node token, and notify_channel seamlessly.
        drop(db);
        let db = Db::open(&scratch.0).unwrap();
        assert_eq!(db.get("totp_secret").as_deref(), Some("JBSWY3DPEHPK3PXP"));
        assert_eq!(db.get("notify_telegram_token").as_deref(), Some("12345:AAH-bot-secret"));
        assert_eq!(db.node(id).unwrap().unwrap().token, "raw-agent-secret-token");
        let ch = db.notify_channel(ch_id).unwrap().unwrap();
        assert_eq!(ch.target, "https://hooks.example.com/secret-hook");
        assert_eq!(ch.secret, "hmac-signing-key");

        // Alert log ring-buffer caps at 500 rows.
        for i in 0..505 {
            db.insert_alert_log(&AlertLogInput {
                event: "service",
                node_name: "sg-edge",
                channel_id: ch_id,
                channel_name: "Webhook",
                channel_kind: "webhook",
                title: &format!("alert-{i}"),
                message: "nginx stopped",
                status: "ok",
                http_code: 200,
                error_msg: "",
            })
            .unwrap();
        }
        let logs = db.alert_logs(600).unwrap();
        assert_eq!(logs.len(), Db::MAX_ALERT_LOGS as usize);
        assert_eq!(logs[0].title, "alert-504");
        assert_eq!(logs.last().unwrap().title, "alert-5");

        // Status pages, incidents, and scoped API keys round-trip cleanly.
        let sp_id = db
            .create_status_page(&StatusPageInput {
                slug: "prod-apac".into(),
                title: "APAC Production".into(),
                subtitle: "Core edge status".into(),
                logo_url: String::new(),
                groups: "APAC".into(),
                node_ids: vec![id],
                show_hardware: false,
                show_matrix: true,
                custom_domain: String::new(),
            })
            .unwrap();
        assert_eq!(db.status_page_by_slug("prod-apac").unwrap().unwrap().id, sp_id);

        let inc_id = db
            .create_incident(&IncidentInput {
                title: "Submarine cable maintenance".into(),
                body: "Rerouting via Tokyo".into(),
                severity: "warning".into(),
                status: "investigating".into(),
                page_slug: String::new(),
                node_ids: vec![id],
            })
            .unwrap();
        assert_eq!(db.public_incidents(None, Utc::now().timestamp()).unwrap().len(), 1);
        db.update_incident(
            inc_id,
            &IncidentInput {
                title: "Submarine cable maintenance".into(),
                body: "Completed".into(),
                severity: "info".into(),
                status: "resolved".into(),
                page_slug: String::new(),
                node_ids: vec![id],
            },
        )
        .unwrap();
        assert!(db.incidents().unwrap()[0].resolved_at.is_some());

        let created_key = db.create_api_key("Grafana", "metrics,read").unwrap();
        assert!(created_key.key.starts_with("lp_"));
        assert!(db.verify_api_key(&created_key.key, "metrics").unwrap());
        assert!(db.verify_api_key(&created_key.key, "read").unwrap());
        assert!(!db.verify_api_key(&created_key.key, "write").unwrap());
        assert!(!db.verify_api_key("lp_invalid_token_value_12345", "metrics").unwrap());
        assert!(db.api_keys().unwrap()[0].last_used_at > 0);
        assert!(db.delete_api_key(created_key.id).unwrap());
        assert!(!db.verify_api_key(&created_key.key, "metrics").unwrap());
    }

    #[test]
    fn v19_tsdb_chunks_compaction_dedup_and_v5_tables_work() {
        let db = db();
        let id = db
            .create_node(&Node { name: "homelab-1".into(), group: "Homelab".into(), ..Default::default() }, "tok")
            .unwrap();

        let now_ts = utc("2026-12-02 10:00:00").timestamp();
        let base_hour = (now_ts - 6 * 3_600).div_euclid(3_600) * 3_600;

        // Insert 5 hours (300 minutes) of varied metrics, plus 15 hot minutes in the current hour.
        for m in 0..300 {
            let ts = base_hour + m * 60;
            let sample = serde_json::json!({
                "cpu": 15.25 + (m % 7) as f64 * 1.5,
                "cpu_max": 45.5,
                "mem_used": 2_000_000_000i64 + m * 4096,
                "swap_used": 1024,
                "disk_used": 20_000_000_000i64,
                "net_rx": 120_000 + m * 100,
                "net_tx": 80_000 + m * 50,
                "net_rx_max": 250_000,
                "net_tx_max": 190_000,
                "tcp": 42 + (m % 5),
                "udp": 8,
                "procs": 160,
                "disk_read": 8192,
                "disk_write": 16384,
                "temp": if m % 3 == 0 { 0.0 } else { 54.5 },
                "cpu_steal": 0.75,
            });
            db.insert_metric(id, ts, &sample).unwrap();
        }
        for m in 0..15 {
            let ts = now_ts - (15 - m) * 60;
            db.insert_metric(id, ts, &serde_json::json!({"cpu": 22.0, "mem_used": 2_100_000_000i64}))
                .unwrap();
        }

        let before_rollup = db.metrics(id, Span::minutes(base_hour, 300)).unwrap();
        let folded = db.roll_up(now_ts, 30).unwrap();
        assert!(folded >= 4);
        assert!(db.stats().unwrap()["metric_chunks"].as_i64().unwrap() >= 4);

        // Before compaction (both metric_chunk and metric populated -> deduped seamlessly).
        let before_compact = db.metrics(id, Span::minutes(base_hour, 300)).unwrap();
        assert_eq!(before_rollup, before_compact);

        // Compact folded hours older than 2 hours -> deletes raw metric rows, preserves exact query output!
        let compacted = db.compact_chunks(now_ts, 7_200).unwrap();
        assert!(compacted >= 180, "compacted={compacted}");
        let after_compact = db.metrics(id, Span::minutes(base_hour, 300)).unwrap();
        assert_eq!(before_rollup, after_compact, "Gorilla TSDB chunk unpacking must match raw SQLite 1:1");

        // RBAC panel_user + session role metadata
        let uid = db.create_panel_user("Alice", "argon2-hash", "operator", "Homelab,APAC").unwrap();
        let rec = db.panel_user_by_username("ALICE").unwrap().unwrap();
        assert_eq!((rec.id, rec.role.as_str(), rec.allowed_groups.as_str()), (uid, "operator", "Homelab,APAC"));
        db.create_user_session(
            "sess-op",
            Utc::now().timestamp() + 3600,
            uid,
            "alice",
            "operator",
            "Homelab,APAC",
        )
        .unwrap();
        assert_eq!(db.session_meta("sess-op").unwrap().role, "operator");
        db.delete_panel_user(uid).unwrap();
        assert!(db.session_meta("sess-op").is_none(), "deleting user revokes sessions immediately");

        // Push monitor webhook & status page custom domain
        let (pm_id, pm_tok) = db
            .create_push_monitor(&PushMonitorInput {
                name: "Nightly Backup".into(),
                group_name: "Homelab".into(),
                interval_secs: 300,
                grace_secs: 60,
                notify: true,
                ..Default::default()
            })
            .unwrap();
        let (pm_row, prev_down, should_alert_fail) =
            db.record_push_ping(&pm_tok, "ok", Some(85), "done", now_ts).unwrap().unwrap();
        assert_eq!((pm_row.id, pm_row.last_ping_ms, prev_down, should_alert_fail), (pm_id, Some(85), 0, false));

        let sp_id = db
            .create_status_page(&StatusPageInput {
                slug: "homelab".into(),
                title: "Homelab".into(),
                subtitle: String::new(),
                logo_url: String::new(),
                groups: "Homelab".into(),
                node_ids: vec![id],
                show_hardware: true,
                show_matrix: true,
                custom_domain: "Status.Example.COM".into(),
            })
            .unwrap();
        assert_eq!(db.status_page_by_domain("status.example.com").unwrap().unwrap().id, sp_id);
    }

    #[test]
    fn a_status_page_webhook_target_is_stored_once_per_page() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        db.create_status_page(&StatusPageInput {
            slug: "public".into(),
            title: "Public".into(),
            ..Default::default()
        })
        .unwrap();

        let target = "https://hooks.example.com/incidents";
        let first = db.create_status_subscriber("public", "webhook", target).unwrap();
        let repeated = db.create_status_subscriber("public", "webhook", target).unwrap();

        assert_eq!(first, repeated);
        assert_eq!(db.status_subscribers(None).unwrap().len(), 1);
    }

    #[test]
    fn one_status_page_cannot_consume_another_pages_subscriber_quota() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        for slug in ["first", "second"] {
            db.create_status_page(&StatusPageInput { slug: slug.into(), title: slug.into(), ..Default::default() }).unwrap();
        }

        for index in 0..Db::MAX_STATUS_SUBSCRIBERS_PER_PAGE {
            db.create_status_subscriber("first", "webhook", &format!("https://hooks.example.com/{index}")).unwrap();
        }
        assert!(db.create_status_subscriber("first", "webhook", "https://hooks.example.com/overflow").is_err());
        db.create_status_subscriber("second", "webhook", "https://hooks.example.com/second").unwrap();
        assert_eq!(db.status_subscribers(None).unwrap().len(), Db::MAX_STATUS_SUBSCRIBERS_PER_PAGE as usize + 1);
    }

    #[test]
    fn status_subscriber_capacity_is_independent_per_page() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        for page in 0..6 {
            let slug = format!("page-{page}");
            db.create_status_page(&StatusPageInput { slug: slug.clone(), title: slug.clone(), ..Default::default() }).unwrap();
            for index in 0..Db::MAX_STATUS_SUBSCRIBERS_PER_PAGE {
                db.create_status_subscriber(
                    &slug,
                    "webhook",
                    &format!("https://hooks.example.com/{page}/{index}"),
                )
                .unwrap();
            }
        }
        assert_eq!(db.status_subscribers(None).unwrap().len(), 600);
    }

    #[test]
    fn one_client_cannot_refill_status_page_subscriptions_after_rate_windows() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        for slug in ["public", "other"] {
            db.create_status_page(&StatusPageInput {
                slug: slug.into(),
                title: slug.into(),
                ..Default::default()
            })
            .unwrap();
        }
        let first: IpAddr = "2001:db8:1234:5678::1".parse().unwrap();
        let same_network: IpAddr = "2001:db8:1234:5678::ffff".parse().unwrap();
        let other_network: IpAddr = "2001:db8:1234:5679::1".parse().unwrap();

        let first_id = db
            .create_status_subscriber_from_client(
                "public",
                "webhook",
                "https://hooks.example.com/client/0",
                first,
            )
            .unwrap();
        for index in 1..Db::MAX_STATUS_SUBSCRIBERS_PER_SOURCE {
            db.create_status_subscriber_from_client(
                "public",
                "webhook",
                &format!("https://hooks.example.com/client/{index}"),
                first,
            )
            .unwrap();
        }
        let duplicate_id = db
            .create_status_subscriber_from_client(
                "public",
                "webhook",
                "https://hooks.example.com/client/0",
                same_network,
            )
            .unwrap();
        assert_eq!(duplicate_id, first_id, "duplicate targets reuse their existing subscription");
        assert!(db
            .create_status_subscriber_from_client("other", "webhook", "https://hooks.example.com/client/overflow", same_network)
            .is_err());
        db.create_status_subscriber_from_client("other", "webhook", "https://hooks.example.com/other-network", other_network).unwrap();
        assert_eq!(
            db.status_subscribers(None).unwrap().len(),
            Db::MAX_STATUS_SUBSCRIBERS_PER_SOURCE as usize + 1
        );
        drop(db);
        let reopened = Db::open(&scratch.0).unwrap();
        assert!(reopened
            .create_status_subscriber_from_client(
                "other",
                "webhook",
                "https://hooks.example.com/client/after-restart",
                first,
            )
            .is_err());
    }

    #[test]
    fn schema_v22_adds_the_status_subscriber_source_hash() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE status_subscriber (
               id INTEGER PRIMARY KEY,
               page_slug TEXT NOT NULL,
               kind TEXT NOT NULL DEFAULT 'webhook',
               target_enc TEXT NOT NULL,
               target_mask TEXT NOT NULL,
               created_at INTEGER NOT NULL
             );
             PRAGMA user_version = 22;",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO status_subscriber (id, page_slug, kind, target_enc, target_mask, created_at)
             VALUES (1, 'public', 'webhook', 'enc:v1:legacy', 'h***s', 1)",
            [],
        )
        .unwrap();
        let keyring = Keyring::from_bytes([7; 32]).unwrap();

        migrate(&conn, 22, &keyring).unwrap();

        assert!(columns_of(&conn, "status_subscriber").unwrap().contains("source_hash"));
        let legacy: (String, String) = conn
            .query_row("SELECT target_enc, source_hash FROM status_subscriber WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(legacy, ("enc:v1:legacy".into(), String::new()));
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn schema_v22_adds_webpush_subscription_source_hash() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE status_subscriber (
               id INTEGER PRIMARY KEY,
               page_slug TEXT NOT NULL,
               kind TEXT NOT NULL DEFAULT 'webhook',
               target_enc TEXT NOT NULL,
               target_mask TEXT NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE webpush_subscription (
               id INTEGER PRIMARY KEY,
               scope TEXT NOT NULL,
               endpoint TEXT NOT NULL,
               p256dh TEXT NOT NULL,
               auth TEXT NOT NULL,
               admin_session TEXT NOT NULL DEFAULT '',
               created_at INTEGER NOT NULL,
               UNIQUE(scope, endpoint)
             );
             PRAGMA user_version = 22;",
        )
        .unwrap();
        let keyring = Keyring::from_bytes([7; 32]).unwrap();

        migrate(&conn, 22, &keyring).unwrap();

        assert!(columns_of(&conn, "webpush_subscription").unwrap().contains("source_hash"));
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn one_client_cannot_exhaust_webpush_subscriptions_for_a_status_page() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        db.create_status_page(&StatusPageInput {
            slug: "public".into(),
            title: "Public".into(),
            ..Default::default()
        })
        .unwrap();
        let first: IpAddr = "2001:db8:aaaa:bbbb::1".parse().unwrap();
        let same_network: IpAddr = "2001:db8:aaaa:bbbb::ffff".parse().unwrap();
        let other_network: IpAddr = "2001:db8:aaaa:cccc::1".parse().unwrap();

        for idx in 0..Db::MAX_WEBPUSH_SUBS_PER_SOURCE {
            db.upsert_webpush_sub_from_client(
                "status:public",
                &format!("https://push.example.com/sub/{idx}"),
                "p256dh",
                "auth",
                first,
            )
            .unwrap();
        }
        assert!(db
            .upsert_webpush_sub_from_client(
                "status:public",
                "https://push.example.com/sub/overflow",
                "p256dh",
                "auth",
                same_network,
            )
            .is_err());
        db.upsert_webpush_sub_from_client(
            "status:public",
            "https://push.example.com/sub/other",
            "p256dh",
            "auth",
            other_network,
        )
        .unwrap();
    }

    #[test]
    fn exhausted_source_cannot_probe_other_sources_status_subscribers() {
        let scratch = Scratch::new();
        let db = Db::open(&scratch.0).unwrap();
        db.create_status_page(&StatusPageInput {
            slug: "public".into(),
            title: "Public".into(),
            ..Default::default()
        })
        .unwrap();
        let victim: IpAddr = "198.51.100.10".parse().unwrap();
        let attacker: IpAddr = "198.51.100.20".parse().unwrap();
        let secret_hook = "https://hooks.example.com/victim-secret";
        db.create_status_subscriber_from_client("public", "webhook", secret_hook, victim).unwrap();
        for idx in 0..Db::MAX_STATUS_SUBSCRIBERS_PER_SOURCE {
            db.create_status_subscriber_from_client(
                "public",
                "webhook",
                &format!("https://hooks.example.com/attacker/{idx}"),
                attacker,
            )
            .unwrap();
        }
        assert!(db
            .create_status_subscriber_from_client("public", "webhook", secret_hook, attacker)
            .is_err());
    }

    #[test]
    fn sla_summary_ignores_pre_onboarding_and_floored_hour_padding() {
        let db = db();
        let precreated = db
            .create_node(&Node { name: "precreated".into(), public: true, ..Default::default() }, "t-pre")
            .unwrap();
        let outage_node = db
            .create_node(&Node { name: "outage".into(), public: true, ..Default::default() }, "t-out")
            .unwrap();
        let died_early = db
            .create_node(&Node { name: "died-early".into(), public: true, ..Default::default() }, "t-die")
            .unwrap();
        let long_lived = db
            .create_node(&Node { name: "long-lived".into(), public: true, ..Default::default() }, "t-old")
            .unwrap();

        let now = utc("2026-12-01 12:30:00");
        let now_ts = now.timestamp();
        let h09 = utc("2026-12-01 09:00:00").timestamp();
        let h10 = utc("2026-12-01 10:00:00").timestamp();
        let sample = serde_json::json!({ "cpu": 5.0, "mem_used": 100 });

        // 1. Pre-created at 10:06, agent connects at 10:14 (46 mins in birth hour), online through 12:29.
        db.conn()
            .execute(
                "UPDATE node SET created_at = ?1, last_seen = ?2 WHERE id = ?3",
                params![h10 + 6 * 60, now_ts - 60, precreated],
            )
            .unwrap();
        for m in 14..150 {
            db.insert_metric(precreated, h10 + m * 60, &sample).unwrap();
        }

        // 2. Created at 09:38, joins at 09:40 (20 mins), full 10:00 hour (60 mins),
        //    real 30-min outage 11:00..11:29, back 11:30..12:29 (60 mins).
        //    Active span = 170 mins, reported = 140 mins -> 82.35%.
        db.conn()
            .execute(
                "UPDATE node SET created_at = ?1, last_seen = ?2 WHERE id = ?3",
                params![h09 + 38 * 60, now_ts - 60, outage_node],
            )
            .unwrap();
        for m in 40..120 {
            db.insert_metric(outage_node, h09 + m * 60, &sample).unwrap();
        }
        for m in 150..210 {
            db.insert_metric(outage_node, h09 + m * 60, &sample).unwrap();
        }

        // 3. Created at 10:00, reports 10:05..10:14 (10 mins), last_seen 10:15, then offline through 12:30.
        //    Active span = 145 mins, reported = 10 mins -> 6.90%.
        db.conn()
            .execute(
                "UPDATE node SET created_at = ?1, last_seen = ?2 WHERE id = ?3",
                params![h10, h10 + 15 * 60, died_early],
            )
            .unwrap();
        for m in 5..15 {
            db.insert_metric(died_early, h10 + m * 60, &sample).unwrap();
        }

        // Roll up complete hours (< 12:00) into metric_hour while keeping 12:00..12:29 in metric.
        db.roll_up(now_ts, 30).unwrap();

        // 4. Long-lived node created before the 30-day window with a real 30-min outage in window_start hour 0.
        let window_start = utc("2026-11-02 00:00:00").timestamp();
        let rolled_at = rolled(&db.conn()).unwrap().unwrap();
        db.conn()
            .execute(
                "UPDATE node SET created_at = ?1, last_seen = ?2 WHERE id = ?3",
                params![window_start - 86_400, now_ts - 60, long_lived],
            )
            .unwrap();
        {
            let conn = db.conn();
            let mut ts = window_start;
            while ts < rolled_at {
                let mins = if ts == window_start { 30 } else { 60 };
                conn.execute(
                    "INSERT INTO metric_hour (
                         node_id, ts, minutes, cpu, cpu_max, mem_used, swap_used, disk_used,
                         net_rx, net_tx, net_rx_max, net_tx_max, tcp, udp, procs
                     ) VALUES (?1, ?2, ?3, 5.0, 5.0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0)",
                    params![long_lived, ts, mins],
                )
                .unwrap();
                ts += 3_600;
            }
        }
        let mut min_ts = rolled_at;
        while min_ts < now_ts {
            db.insert_metric(long_lived, min_ts, &sample).unwrap();
            min_ts += 60;
        }

        let zone = Zone::parse("UTC").unwrap();
        let sla = db.sla_summary(now, &zone).unwrap();

        let (pre_pct, pre_bars) = sla[&precreated];
        assert_eq!(pre_pct, Some(100.0), "pre-created node should be 100% once active");
        assert_eq!(pre_bars.unwrap()[29], 100);

        let (out_pct, _) = sla[&outage_node];
        assert_eq!(out_pct, Some(82.35), "only real mid-run outage should reduce SLA");

        let (die_pct, _) = sla[&died_early];
        assert_eq!(die_pct, Some(6.9), "node offline after birth hour must count downtime");

        let (old_pct, _) = sla[&long_lived];
        assert_eq!(old_pct, Some(99.93), "long-lived node outage at window_start must count");
    }

    #[test]
    fn sla_summary_exempts_hub_restart_windows_while_counting_real_outages() {
        let db = db();
        let now = utc("2026-12-07 06:00:00");
        let now_ts = now.timestamp();
        let start_ts = utc("2026-12-07 00:00:00").timestamp();

        let restart_only = db
            .create_node(&Node { name: "restart-only".into(), public: true, ..Default::default() }, "t-r1")
            .unwrap();
        let real_outage = db
            .create_node(&Node { name: "real-outage".into(), public: true, ..Default::default() }, "t-r2")
            .unwrap();
        let sample = serde_json::json!({"cpu": 5.0, "mem_used": 100});

        // Both nodes active since 00:00 (360 minutes).
        for id in [restart_only, real_outage] {
            db.conn()
                .execute(
                    "UPDATE node SET created_at = ?1, last_seen = ?2 WHERE id = ?3",
                    params![start_ts, now_ts - 60, id],
                )
                .unwrap();
        }
        // Hub restarted at 03:00:00..03:00:05; remote node missed 2 minutes (03:00 & 03:01).
        for m in 0..360 {
            let ts = start_ts + m * 60;
            if m != 180 && m != 181 {
                db.insert_metric(restart_only, ts, &sample).unwrap();
            }
            // real_outage also missed 30 minutes at 04:00..04:29 outside any restart window.
            if m != 180 && m != 181 && !(240..270).contains(&m) {
                db.insert_metric(real_outage, ts, &sample).unwrap();
            }
        }
        db.roll_up(now_ts, 30).unwrap();

        // Record graceful hub stop + restart at 03:00:00..03:00:05.
        db.record_hub_stop(start_ts + 180 * 60).unwrap();
        db.record_hub_restart(start_ts + 180 * 60 + 5).unwrap();

        let zone = Zone::parse("UTC").unwrap();
        let sla = db.sla_summary(now, &zone).unwrap();
        assert_eq!(sla[&restart_only].0, Some(100.0), "hub restart/upgrade gap must not lower SLA");
        assert_eq!(sla[&restart_only].1.unwrap()[29], 100);
        let outage_pct = sla[&real_outage].0.unwrap();
        assert!(outage_pct < 93.0 && outage_pct > 90.0, "real 30-min outage must still reduce SLA: {outage_pct}");
    }

    #[test]
    fn v52_ping_task_card_pin_chain_meta_and_focus_probes_never_leak_target() {
        let db = db();
        let pub_node = db
            .create_node(&Node { name: "hk-pub".into(), public: true, ..Default::default() }, "tok-pub")
            .unwrap();
        let priv_node = db
            .create_node(&Node { name: "hk-priv".into(), public: false, ..Default::default() }, "tok-priv")
            .unwrap();

        let unpinned = db
            .save_ping_task(&PingTask {
                name: "Unpinned".into(),
                target: "1.1.1.1:443".into(),
                interval: 60,
                nodes: vec![pub_node],
                card_pin: false,
                chain: "Direct".into(),
                ..Default::default()
            })
            .unwrap();
        let pinned = db
            .save_ping_task(&PingTask {
                name: "Pinned-E2E".into(),
                target: "secret-upstream.internal:8443".into(),
                interval: 30,
                kind: "tcp".into(),
                nodes: vec![pub_node, priv_node],
                card_pin: true,
                chain: "HK -> JP -> US".into(),
                ..Default::default()
            })
            .unwrap();

        let tasks = db.ping_tasks().unwrap();
        let stored = tasks.iter().find(|t| t.id == pinned).unwrap();
        assert!(stored.card_pin);
        assert_eq!(stored.chain, "HK -> JP -> US");

        // Update card_pin & chain round-trip.
        db.save_ping_task(&PingTask {
            id: unpinned,
            name: "Unpinned".into(),
            target: "1.1.1.1:443".into(),
            interval: 60,
            nodes: vec![pub_node],
            card_pin: false,
            chain: "Direct v2".into(),
            ..Default::default()
        })
        .unwrap();

        let meta = db.ping_task_meta(pub_node).unwrap();
        let pinned_meta = &meta[&pinned.to_string()];
        assert_eq!(pinned_meta["kind"], "tcp");
        assert_eq!(pinned_meta["chain"], "HK -> JP -> US");
        assert_eq!(pinned_meta["interval"], 30);
        assert_eq!(pinned_meta["card_pin"], true);
        assert!(pinned_meta.get("target").is_none(), "probe_meta must never expose target");

        let now_ts = 1_770_000_000i64;
        db.insert_pings(
            pub_node,
            &[
                (pinned, now_ts - 90, 20),
                (pinned, now_ts - 60, -1),
                (pinned, now_ts - 30, 35),
                (pinned, now_ts, 40),
            ],
        )
        .unwrap();
        db.insert_pings(priv_node, &[(pinned, now_ts, 12)]).unwrap();

        let pub_focus = db.focus_probes(false, 24, None).unwrap();
        assert!(pub_focus["probes"].get(priv_node.to_string()).is_none(), "private node hidden");
        let entry = &pub_focus["probes"][&pub_node.to_string()];
        assert_eq!(entry["source"], "ping");
        assert_eq!(entry["task_id"], pinned);
        assert_eq!(entry["chain"], "HK -> JP -> US");
        assert_eq!(entry["latest_ms"], 40);
        assert_eq!(entry["fail_rate"], 25.0);
        assert_eq!(entry["bars"].as_array().unwrap().len(), 4);
        assert_eq!(entry["bars"][0]["ts"], now_ts - 90);
        assert_eq!(entry["bars"][1]["ok"], false);
        assert!(entry["bars"][1]["ms"].is_null());
        assert!(entry.get("target").is_none(), "focus_probes must never expose target");
        assert!(!pub_focus.to_string().contains("secret-upstream.internal"));

        let full_focus = db.focus_probes(true, 24, None).unwrap();
        assert!(full_focus["probes"].get(priv_node.to_string()).is_some());
    }

    #[test]
    fn v52_push_monitor_anti_flap_samples_public_list_and_history_stats() {
        let db = db();
        let node_id = db
            .create_node(&Node { name: "hk-relay".into(), public: true, ..Default::default() }, "tok-r")
            .unwrap();
        let (pub_id, pub_tok) = db
            .create_push_monitor(&PushMonitorInput {
                name: "HK->JP Tunnel".into(),
                group_name: "Relay".into(),
                interval_secs: 60,
                grace_secs: 30,
                notify: true,
                public: true,
                node_id: Some(node_id),
                chain: "GZ -> HK -> JP".into(),
                alert_after: 3,
            })
            .unwrap();
        let (priv_id, _priv_tok) = db
            .create_push_monitor(&PushMonitorInput {
                name: "Private Cron".into(),
                group_name: "Ops".into(),
                interval_secs: 300,
                grace_secs: 60,
                notify: true,
                public: false,
                node_id: None,
                chain: String::new(),
                alert_after: 3,
            })
            .unwrap();

        let base = 1_770_000_000i64;
        // 1st and 2nd failure: should NOT alert, down_since stays 0.
        let (r1, pd1, alert1) = db.record_push_ping(&pub_tok, "fail", None, "timeout 1", base).unwrap().unwrap();
        assert_eq!((r1.fail_streak, r1.down_since, pd1, alert1), (1, 0, 0, false));
        let (r2, pd2, alert2) = db.record_push_ping(&pub_tok, "fail", None, "timeout 2", base + 60).unwrap().unwrap();
        assert_eq!((r2.fail_streak, r2.down_since, pd2, alert2), (2, 0, 0, false));
        // 3rd failure hits alert_after=3: triggers alert and sets down_since.
        let (r3, pd3, alert3) = db.record_push_ping(&pub_tok, "fail", None, "timeout 3", base + 120).unwrap().unwrap();
        assert_eq!((r3.fail_streak, r3.down_since, pd3, alert3), (3, base + 120, 0, true));
        // 4th failure: already down, must NOT re-alert.
        let (r4, pd4, alert4) = db.record_push_ping(&pub_tok, "fail", None, "timeout 4", base + 180).unwrap().unwrap();
        assert_eq!((r4.fail_streak, r4.down_since, pd4, alert4), (4, base + 120, base + 120, false));
        // Recovery: prev_down > 0, fail_streak resets to 0.
        let (r5, pd5, alert5) = db.record_push_ping(&pub_tok, "ok", Some(50), "ok", base + 240).unwrap().unwrap();
        assert_eq!((r5.fail_streak, r5.down_since, pd5, alert5), (0, 0, base + 120, false));
        // Additional ok samples for percentile stats: 50, 100, 150, 200, 500 (5 ok + 4 fail = 9 total).
        for (idx, ms) in [100i64, 150, 200, 500].into_iter().enumerate() {
            let ts = base + 300 + (idx as i64) * 60;
            db.record_push_ping(&pub_tok, "ok", Some(ms), "ok", ts).unwrap().unwrap();
        }

        let now = base + 500;
        let pub_list = db.public_push_monitors(now, false, None).unwrap();
        assert_eq!(pub_list.len(), 1, "only public=1 monitors appear in public list");
        let item = &pub_list[0];
        assert_eq!(item["id"], pub_id);
        assert_eq!(item["chain"], "GZ -> HK -> JP");
        assert_eq!(item["node_id"], node_id);
        assert_eq!(item["stale"], false);
        assert_eq!(item["samples"].as_array().unwrap().len(), 9);
        assert!(item.get("token").is_none(), "public list must never leak token");
        assert!(item.get("push_url").is_none(), "public list must never leak push_url");
        assert!(!item.to_string().contains(&pub_tok));

        // Private monitor hidden when allow_private=false, visible when true.
        assert!(db.push_monitor_history(priv_id, 24, now, false).unwrap().is_none());
        assert!(db.push_monitor_history(priv_id, 24, now, true).unwrap().is_some());

        // History stats verification: 9 total, 4 fail (44.4%), valid ok ms = [50, 100, 150, 200, 500].
        // avg = 1000 / 5 = 200.0, p99 = 500, min = 50, max = 500, latest = 500.
        let hist = db.push_monitor_history(pub_id, 24, now, false).unwrap().unwrap();
        assert_eq!(hist["stats"]["count"], 9);
        assert_eq!(hist["stats"]["latest_ms"], 500);
        assert_eq!(hist["stats"]["avg_ms"], 200.0);
        assert_eq!(hist["stats"]["p99_ms"], 500);
        assert_eq!(hist["stats"]["min_ms"], 50);
        assert_eq!(hist["stats"]["max_ms"], 500);
        assert_eq!(hist["stats"]["fail_rate"], 44.4);
        assert!(!hist.to_string().contains(&pub_tok));
    }

    #[test]
    fn record_push_ping_with_node_dynamically_rebinds_card() {
        let db = db();
        let dmit = db
            .create_node(&Node { name: "DMIT-MALIBU".into(), public: true, ..Default::default() }, "tok-dmit")
            .unwrap();
        let po0_hk = db
            .create_node(&Node { name: "PO0-HK".into(), public: true, ..Default::default() }, "tok-hk")
            .unwrap();
        let po0_jp = db
            .create_node(&Node { name: "PO0-JP".into(), public: true, ..Default::default() }, "tok-jp")
            .unwrap();
        let (_id, tok) = db
            .create_push_monitor(&PushMonitorInput {
                name: "家庭→当前出口｜OpenAI".into(),
                group_name: "Home".into(),
                interval_secs: 60,
                grace_secs: 60,
                notify: true,
                public: true,
                node_id: Some(dmit),
                chain: "Home -> Active".into(),
                alert_after: 3,
            })
            .unwrap();
        let base = 1_770_000_000i64;

        // No node param keeps existing binding.
        let (r0, _, _) = db.record_push_ping_with_node(&tok, "ok", Some(120), "ok", None, base).unwrap().unwrap();
        assert_eq!(r0.node_id, Some(dmit));

        // Switch to PO0-HK (case-insensitive match).
        let (r1, _, _) = db
            .record_push_ping_with_node(&tok, "ok", Some(95), "PO0-HK", Some("po0-hk"), base + 60)
            .unwrap()
            .unwrap();
        assert_eq!(r1.node_id, Some(po0_hk));

        // Unknown node keeps current binding unchanged.
        let (r2, _, _) = db
            .record_push_ping_with_node(&tok, "ok", Some(98), "unknown", Some("NO-SUCH-NODE"), base + 120)
            .unwrap()
            .unwrap();
        assert_eq!(r2.node_id, Some(po0_hk));

        // Switch to PO0-JP.
        let (r3, _, _) = db
            .record_push_ping_with_node(&tok, "ok", Some(110), "PO0-JP", Some("PO0-JP"), base + 180)
            .unwrap()
            .unwrap();
        assert_eq!(r3.node_id, Some(po0_jp));

        // "none" detaches card binding (top bar only).
        let (r4, _, _) = db
            .record_push_ping_with_node(&tok, "ok", Some(190), "PO0-US", Some("none"), base + 240)
            .unwrap()
            .unwrap();
        assert_eq!(r4.node_id, None);

        // Dynamic display title updates name cleanly without touching card binding.
        let (r5, _, _) = db
            .record_push_ping_with_options(
                &tok,
                "ok",
                Some(88),
                "ACTIVE_PO0_HK",
                None,
                Some("家庭→当前出口(PO0-HK)"),
                base + 300,
            )
            .unwrap()
            .unwrap();
        assert_eq!(r5.name, "家庭→当前出口(PO0-HK)");
        assert_eq!(r5.node_id, None);
    }

    #[test]
    fn agent_ping_relay_feeds_push_monitor_and_hides_from_matrix() {
        let db = db();
        let src = db
            .create_node(&Node { name: "PO0-HK".into(), public: true, ..Default::default() }, "tok-src")
            .unwrap();
        let dst = db
            .create_node(&Node { name: "WAP-SG".into(), public: true, ..Default::default() }, "tok-dst")
            .unwrap();
        let (pm_id, _) = db
            .create_push_monitor(&PushMonitorInput {
                name: "PO0HK→WAP-SG出口".into(),
                group_name: "card".into(),
                interval_secs: 60,
                grace_secs: 60,
                notify: true,
                public: true,
                node_id: Some(dst),
                chain: "PO0-HK → WAP-SG".into(),
                alert_after: 3,
            })
            .unwrap();
        let task_id = db
            .save_ping_task(&PingTask {
                name: "PO0HK→WAP-SG".into(),
                target: "23.94.192.251".into(),
                interval: 60,
                nodes: vec![src],
                kind: "icmp".into(),
                chain: format!("push:{pm_id}"),
                ..Default::default()
            })
            .unwrap();
        let now = 1_770_000_600i64;
        db.insert_pings(src, &[(task_id, now, 34)]).unwrap();

        let pub_pms = db.public_push_monitors(now + 10, true, None).unwrap();
        let hit = pub_pms.iter().find(|v| v["id"].as_i64() == Some(pm_id)).unwrap();
        assert_eq!(hit["last_status"].as_str(), Some("ok"));
        assert_eq!(hit["last_ping_ms"].as_i64(), Some(34));
        assert_eq!(hit["node_id"].as_i64(), Some(dst));
        assert_eq!(hit["samples"].as_array().unwrap().len(), 1);

        let matrix = db.latency_matrix(1, true, now + 10).unwrap();
        assert!(
            matrix["tasks"].as_array().unwrap().iter().all(|t| t["id"].as_i64() != Some(task_id)),
            "push:<id> relay tasks must stay out of the latency matrix"
        );
    }
}
