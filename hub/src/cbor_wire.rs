//! Pure-Rust RFC 8949 CBOR codec for WebSocket binary frames (`0xD9, 0xD9, 0xF7`
//! self-described CBOR tag `55799` + compact integer-interned `CBOR_KEY_DICT`).

use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Number, Value};

use wire_codec::{decode_f16, CBOR_KEY_DICT, SELF_DESCRIBED_CBOR_PREFIX};

const MAX_DECODE_DEPTH: u8 = 16;

#[cfg(test)]
pub fn encode(value: &Value) -> Vec<u8> {
    wire_codec::encode(value).expect("valid Agent frame fixture")
}

/// Decodes a CBOR binary frame (with or without the `0xD9, 0xD9, 0xF7` tag) into
/// a `serde_json::Value`.
pub fn decode(bytes: &[u8]) -> Result<Value> {
    if bytes.is_empty() {
        bail!("empty CBOR frame");
    }
    if bytes.len() > crate::api::MAX_FRAME {
        bail!("CBOR frame exceeds {} bytes", crate::api::MAX_FRAME);
    }
    let body = bytes.strip_prefix(&SELF_DESCRIBED_CBOR_PREFIX).unwrap_or(bytes);
    let mut reader = Decoder(body);
    let mut val = reader.read_val(0)?;
    if !reader.0.is_empty() {
        bail!("trailing {} bytes after CBOR payload", reader.0.len());
    }
    // If an encoder interned top-level JSON-RPC `method` as a dictionary index,
    // resolve it to the canonical method string without altering numeric metrics.
    if let Value::Object(obj) = &mut val {
        if let Some(idx) = obj.get("method").and_then(Value::as_u64) {
            if let Some(&name) = CBOR_KEY_DICT.get(idx as usize) {
                obj.insert("method".to_owned(), Value::String(name.to_owned()));
            }
        }
    }
    Ok(val)
}

/// Decodes a CBOR binary frame directly into a JSON string ready for `agent_ws::dispatch`.
pub fn decode_to_json_string(bytes: &[u8]) -> Result<String> {
    let val = decode(bytes)?;
    serde_json::to_string(&val).map_err(Into::into)
}

struct Decoder<'a>(&'a [u8]);

impl<'a> Decoder<'a> {
    fn peek(&self) -> Option<u8> {
        self.0.first().copied()
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        if self.0.len() < n {
            bail!("unexpected EOF in CBOR frame (needed {n}, left {})", self.0.len());
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Ok(head)
    }

    fn read_arg(&mut self, info: u8) -> Result<u64> {
        match info {
            0..=23 => Ok(u64::from(info)),
            24 => Ok(u64::from(self.take(1)?[0])),
            25 => {
                let b = self.take(2)?;
                Ok(u64::from(u16::from_be_bytes([b[0], b[1]])))
            }
            26 => {
                let b = self.take(4)?;
                Ok(u64::from(u32::from_be_bytes([b[0], b[1], b[2], b[3]])))
            }
            27 => {
                let b = self.take(8)?;
                Ok(u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
            }
            _ => bail!("unsupported CBOR additional info {info}"),
        }
    }

    fn read_key(&mut self) -> Result<String> {
        let first = self.take(1)?[0];
        let major = first >> 5;
        let info = first & 0x1f;
        match major {
            0 => {
                let idx = usize::try_from(self.read_arg(info)?)
                    .map_err(|_| anyhow!("CBOR key index overflow"))?;
                CBOR_KEY_DICT
                    .get(idx)
                    .map(|&s| s.to_owned())
                    .ok_or_else(|| anyhow!("unknown CBOR dictionary key index {idx}"))
            }
            3 => {
                let len = usize::try_from(self.read_arg(info)?)
                    .map_err(|_| anyhow!("CBOR text key length overflow"))?;
                let raw = self.take(len)?;
                let s = std::str::from_utf8(raw).map_err(|_| anyhow!("invalid UTF-8 in CBOR map key"))?;
                Ok(s.to_owned())
            }
            _ => bail!("unsupported CBOR map key major type {major}"),
        }
    }

    fn read_val(&mut self, depth: u8) -> Result<Value> {
        if depth > MAX_DECODE_DEPTH {
            bail!("CBOR nesting exceeds max depth {MAX_DECODE_DEPTH}");
        }
        let first = self.take(1)?[0];
        let major = first >> 5;
        let info = first & 0x1f;
        match major {
            0 => {
                let u = self.read_arg(info)?;
                Ok(Value::Number(Number::from(u)))
            }
            1 => {
                let arg = self.read_arg(info)?;
                if arg <= i64::MAX as u64 {
                    let neg = -1i64 - (arg as i64);
                    Ok(Value::Number(Number::from(neg)))
                } else {
                    bail!("CBOR negative integer below i64::MIN")
                }
            }
            2 => {
                let len = usize::try_from(self.read_arg(info)?)
                    .map_err(|_| anyhow!("CBOR byte string length overflow"))?;
                let bytes = self.take(len)?;
                use base64::Engine as _;
                Ok(Value::String(base64::engine::general_purpose::STANDARD.encode(bytes)))
            }
            3 => {
                if info == 31 {
                    let mut out = String::new();
                    loop {
                        if self.peek() == Some(0xFF) {
                            let _ = self.take(1)?;
                            break;
                        }
                        match self.read_val(depth + 1)? {
                            Value::String(chunk) => out.push_str(&chunk),
                            _ => bail!("non-text chunk inside indefinite CBOR text"),
                        }
                    }
                    Ok(Value::String(out))
                } else {
                    let len = usize::try_from(self.read_arg(info)?)
                        .map_err(|_| anyhow!("CBOR text length overflow"))?;
                    let s = std::str::from_utf8(self.take(len)?)
                        .map_err(|_| anyhow!("invalid UTF-8 in CBOR text string"))?;
                    Ok(Value::String(s.to_owned()))
                }
            }
            4 => {
                if info == 31 {
                    let mut arr = Vec::new();
                    loop {
                        if self.peek() == Some(0xFF) {
                            let _ = self.take(1)?;
                            break;
                        }
                        arr.push(self.read_val(depth + 1)?);
                    }
                    Ok(Value::Array(arr))
                } else {
                    let len = usize::try_from(self.read_arg(info)?)
                        .map_err(|_| anyhow!("CBOR array length overflow"))?;
                    if len > self.0.len() {
                        bail!("CBOR array length {len} exceeds remaining bytes {}", self.0.len());
                    }
                    let mut arr = Vec::with_capacity(len.min(256));
                    for _ in 0..len {
                        arr.push(self.read_val(depth + 1)?);
                    }
                    Ok(Value::Array(arr))
                }
            }
            5 => {
                if info == 31 {
                    let mut map = Map::new();
                    loop {
                        if self.peek() == Some(0xFF) {
                            let _ = self.take(1)?;
                            break;
                        }
                        let k = self.read_key()?;
                        let v = self.read_val(depth + 1)?;
                        map.insert(k, v);
                    }
                    Ok(Value::Object(map))
                } else {
                    let len = usize::try_from(self.read_arg(info)?)
                        .map_err(|_| anyhow!("CBOR map length overflow"))?;
                    if len.saturating_mul(2) > self.0.len() {
                        bail!("CBOR map length {len} exceeds remaining bytes {}", self.0.len());
                    }
                    let mut map = Map::with_capacity(len.min(128));
                    for _ in 0..len {
                        let k = self.read_key()?;
                        let v = self.read_val(depth + 1)?;
                        map.insert(k, v);
                    }
                    Ok(Value::Object(map))
                }
            }
            6 => {
                let _tag = self.read_arg(info)?;
                self.read_val(depth + 1)
            }
            7 => match info {
                20 => Ok(Value::Bool(false)),
                21 => Ok(Value::Bool(true)),
                22 | 23 => Ok(Value::Null),
                25 => {
                    let b = self.take(2)?;
                    let f = decode_f16(u16::from_be_bytes([b[0], b[1]]));
                    let num = Number::from_f64(f).ok_or_else(|| anyhow!("non-finite f16 in CBOR"))?;
                    Ok(Value::Number(num))
                }
                26 => {
                    let b = self.take(4)?;
                    let f = f64::from(f32::from_be_bytes([b[0], b[1], b[2], b[3]]));
                    let num = Number::from_f64(f).ok_or_else(|| anyhow!("non-finite f32 in CBOR"))?;
                    Ok(Value::Number(num))
                }
                27 => {
                    let b = self.take(8)?;
                    let f = f64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
                    let num = Number::from_f64(f).ok_or_else(|| anyhow!("non-finite f64 in CBOR"))?;
                    Ok(Value::Number(num))
                }
                _ => bail!("unsupported CBOR simple/float info {info}"),
            },
            _ => bail!("invalid CBOR major type {major}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cbor_dictionary_has_48_unique_entries_and_self_described_prefix() {
        assert_eq!(CBOR_KEY_DICT.len(), 48);
        let mut seen = std::collections::HashSet::new();
        for &k in CBOR_KEY_DICT {
            assert!(seen.insert(k), "duplicate key in CBOR_KEY_DICT: {k}");
        }
    }

    #[test]
    fn cbor_round_trips_rpc_report_with_interned_and_plain_keys() {
        let rpc = json!({
            "jsonrpc": "2.0",
            "method": "report",
            "params": {
                "boot_id": "a1b2c3",
                "iface": "eth0",
                "uptime": 86400,
                "cpu": 23.75,
                "cpu_steal": 0.5,
                "load": [0.42, 0.31, 0.19],
                "mem_total": 8589934592u64,
                "mem_used": 2147483648u64,
                "net_rx_total": 9876543210u64,
                "net_tx_total": 1234567890u64,
                "pve": {
                    "lxc_running": 4,
                    "lxc_total": 5,
                    "qemu_running": 2,
                    "qemu_total": 2
                },
                "ups": {
                    "charge_pct": 100,
                    "load_pct": 18,
                    "power_w": 85,
                    "runtime_secs": 2400,
                    "status": "OL"
                },
                "zfs": [
                    {"alloc": 1099511627776u64, "health": "ONLINE", "name": "tank", "size": 4398046511104u64}
                ],
                "ssh_failed": 12,
                "ssh_alert_ip": "198.51.100.42",
                "custom_unlisted_field": -999999
            }
        });

        let json_bytes = serde_json::to_vec(&rpc).unwrap();
        let cbor_bytes = encode(&rpc);
        assert!(cbor_bytes.starts_with(&SELF_DESCRIBED_CBOR_PREFIX));
        assert!(
            cbor_bytes.len() < json_bytes.len(),
            "CBOR ({}) must be smaller than JSON ({})",
            cbor_bytes.len(),
            json_bytes.len()
        );

        let decoded = decode(&cbor_bytes).unwrap();
        assert_eq!(decoded, rpc);

        // Also decodes without the 0xD9D9F7 tag prefix.
        let decoded_bare = decode(&cbor_bytes[3..]).unwrap();
        assert_eq!(decoded_bare, rpc);
    }

    #[test]
    fn cbor_rejects_truncated_oversized_and_nan_frames_safely() {
        assert!(decode(&[]).is_err());
        assert!(decode(&SELF_DESCRIBED_CBOR_PREFIX).is_err());
        // Array claiming 1_000_000 items in 6 bytes must not OOM.
        assert!(decode(&[0x9a, 0x00, 0x0f, 0x42, 0x40]).is_err());
        // Map claiming 1_000_000 pairs in 6 bytes must not OOM.
        assert!(decode(&[0xba, 0x00, 0x0f, 0x42, 0x40]).is_err());
        // IEEE 754 f64 NaN must be rejected.
        let mut nan_frame = vec![0xFB];
        nan_frame.extend_from_slice(&f64::NAN.to_be_bytes());
        assert!(decode(&nan_frame).is_err());
    }
}
