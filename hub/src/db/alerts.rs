//! Named notification channels and bounded alert delivery audit log storage.

use anyhow::Result;
use chrono::Utc;
use rusqlite::{params, OptionalExtension, Row};

use super::models::{map_alert_log_row, AlertLogInput, AlertLogRow, NotifyChannelInput, NotifyChannelRow};
use super::schema::next_id;
use super::Db;
use crate::crypto::Keyring;

fn decode_notify_channel(row: &Row<'_>, keyring: &Keyring) -> rusqlite::Result<NotifyChannelRow> {
    let target_enc: String = row.get(3)?;
    let secret_enc: String = row.get(4)?;
    Ok(NotifyChannelRow {
        id: row.get(0)?,
        name: row.get(1)?,
        kind: row.get(2)?,
        target: keyring.open(&target_enc),
        secret: keyring.open(&secret_enc),
        groups: row.get(5)?,
        events: row.get(6)?,
        enabled: row.get::<_, i64>(7)? != 0,
        created_at: row.get(8)?,
    })
}

impl Db {
    pub const MAX_NOTIFY_CHANNELS: i64 = 64;
    pub const MAX_ALERT_LOGS: i64 = 500;

    pub fn notify_channels(&self) -> Result<Vec<NotifyChannelRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, kind, target, secret, groups, events, enabled, created_at
             FROM notify_channel ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| decode_notify_channel(r, &self.keyring))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn notify_channel(&self, id: i64) -> Result<Option<NotifyChannelRow>> {
        Ok(self
            .conn()
            .prepare_cached(
                "SELECT id, name, kind, target, secret, groups, events, enabled, created_at
                 FROM notify_channel WHERE id = ?1",
            )?
            .query_row([id], |r| decode_notify_channel(r, &self.keyring))
            .optional()?)
    }

    pub fn create_notify_channel(&self, input: &NotifyChannelInput) -> Result<i64> {
        let target_enc = self.keyring.seal(&input.target)?;
        let secret_enc = self.keyring.seal(&input.secret)?;
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let existing: i64 = tx.query_row("SELECT COUNT(*) FROM notify_channel", [], |r| r.get(0))?;
        if existing >= Self::MAX_NOTIFY_CHANNELS {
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
                target_enc,
                secret_enc,
                input.groups,
                input.events,
                i64::from(input.enabled),
                Utc::now().timestamp(),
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
        let target_enc = self.keyring.seal(&input.target)?;
        let update_secret = !input.secret.is_empty() || input.clear_secret;
        let secret_enc = if update_secret { self.keyring.seal(&input.secret)? } else { String::new() };
        let changed = self.conn().execute(
            "UPDATE notify_channel
             SET name = ?2, kind = ?3, target = ?4,
                 secret = CASE WHEN ?5 THEN ?6 ELSE secret END,
                 groups = ?7, events = ?8, enabled = ?9
             WHERE id = ?1",
            params![
                id,
                input.name,
                input.kind,
                target_enc,
                update_secret,
                secret_enc,
                input.groups,
                input.events,
                i64::from(input.enabled),
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_notify_channel(&self, id: i64) -> Result<bool> {
        Ok(self.conn().execute("DELETE FROM notify_channel WHERE id = ?1", [id])? > 0)
    }

    pub fn insert_alert_log(&self, entry: &AlertLogInput<'_>) -> Result<i64> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO alert_log
               (created_at, event, node_name, channel_id, channel_name, channel_kind,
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
            "DELETE FROM alert_log WHERE id NOT IN (SELECT id FROM alert_log ORDER BY id DESC LIMIT ?1)",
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
        let rows = stmt.query_map([cap], map_alert_log_row)?;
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
            .query_row([id], map_alert_log_row)
            .optional()?)
    }

    pub fn clear_alert_logs(&self) -> Result<()> {
        self.conn().execute("DELETE FROM alert_log", [])?;
        Ok(())
    }
}
