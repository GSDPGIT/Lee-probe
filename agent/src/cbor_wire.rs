//! Pure-Rust RFC 8949 Self-Described CBOR wire codec (`0xD9, 0xD9, 0xF7` tag 55799)
//! with compact integer-interned map keys (`CBOR_KEY_DICT`) for WebSocket binary frames.

use anyhow::{bail, Result};
use serde_json::{Map, Number, Value};

pub use wire_codec::{encode, encode_into};
use wire_codec::{decode_f16, CBOR_KEY_DICT, MAX_DEPTH, SELF_DESCRIBED_CBOR_PREFIX};

/// Decodes a CBOR byte slice (with or without leading Tag `55799`) into a `serde_json::Value`.
pub fn decode(bytes: &[u8]) -> Result<Value> {
    if bytes.is_empty() {
        bail!("empty CBOR frame");
    }
    let body = bytes.strip_prefix(&SELF_DESCRIBED_CBOR_PREFIX).unwrap_or(bytes);
    if body.is_empty() {
        bail!("truncated self-described CBOR frame");
    }
    let mut cursor = 0usize;
    let val = decode_item(body, &mut cursor, 0)?;
    if cursor != body.len() {
        bail!("trailing {} byte(s) after CBOR root item", body.len() - cursor);
    }
    Ok(val)
}

fn read_byte(input: &[u8], cursor: &mut usize) -> Result<u8> {
    let Some(&b) = input.get(*cursor) else {
        bail!("unexpected EOF at byte {cursor}");
    };
    *cursor += 1;
    Ok(b)
}

fn read_slice<'a>(input: &'a [u8], cursor: &mut usize, len: usize) -> Result<&'a [u8]> {
    let end = cursor
        .checked_add(len)
        .ok_or_else(|| anyhow::anyhow!("CBOR length overflow at byte {cursor}"))?;
    let Some(slice) = input.get(*cursor..end) else {
        bail!("unexpected EOF reading {len} byte(s) at {cursor}");
    };
    *cursor = end;
    Ok(slice)
}

fn read_argument(input: &[u8], cursor: &mut usize, ai: u8) -> Result<u64> {
    match ai {
        0..=23 => Ok(u64::from(ai)),
        24 => Ok(u64::from(read_byte(input, cursor)?)),
        25 => {
            let s = read_slice(input, cursor, 2)?;
            Ok(u64::from(u16::from_be_bytes([s[0], s[1]])))
        }
        26 => {
            let s = read_slice(input, cursor, 4)?;
            Ok(u64::from(u32::from_be_bytes([s[0], s[1], s[2], s[3]])))
        }
        27 => {
            let s = read_slice(input, cursor, 8)?;
            Ok(u64::from_be_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]))
        }
        31 => bail!("indefinite-length CBOR items are not supported"),
        _ => bail!("reserved CBOR additional information {ai}"),
    }
}

fn float_to_json(f: f64) -> Result<Value> {
    let Some(num) = Number::from_f64(f) else {
        bail!("non-finite CBOR float {f}");
    };
    Ok(Value::Number(num))
}

fn decode_map_key(input: &[u8], cursor: &mut usize) -> Result<String> {
    let head = read_byte(input, cursor)?;
    let major = head >> 5;
    let ai = head & 0x1f;
    match major {
        0 => {
            let idx = usize::try_from(read_argument(input, cursor, ai)?)
                .map_err(|_| anyhow::anyhow!("CBOR key index overflow"))?;
            let Some(&key) = CBOR_KEY_DICT.get(idx) else {
                bail!("unknown CBOR interned key index {idx}");
            };
            Ok(key.to_owned())
        }
        3 => {
            let len = usize::try_from(read_argument(input, cursor, ai)?)
                .map_err(|_| anyhow::anyhow!("CBOR string key length overflow"))?;
            let raw = read_slice(input, cursor, len)?;
            let text = std::str::from_utf8(raw)
                .map_err(|_| anyhow::anyhow!("invalid UTF-8 in CBOR map key"))?;
            Ok(text.to_owned())
        }
        _ => bail!("unsupported CBOR map key major type {major}"),
    }
}

fn decode_item(input: &[u8], cursor: &mut usize, depth: usize) -> Result<Value> {
    if depth > MAX_DEPTH {
        bail!("CBOR nesting depth exceeded {MAX_DEPTH}");
    }
    let head = read_byte(input, cursor)?;
    let major = head >> 5;
    let ai = head & 0x1f;

    match major {
        0 => {
            let u = read_argument(input, cursor, ai)?;
            Ok(Value::Number(u.into()))
        }
        1 => {
            let arg = read_argument(input, cursor, ai)?;
            if arg <= i64::MAX as u64 {
                let neg = !(arg as i64);
                Ok(Value::Number(neg.into()))
            } else {
                bail!("CBOR negative integer -1 - {arg} overflows i64");
            }
        }
        2 => {
            let len = usize::try_from(read_argument(input, cursor, ai)?)
                .map_err(|_| anyhow::anyhow!("CBOR byte string length overflow"))?;
            let bytes = read_slice(input, cursor, len)?;
            let arr: Vec<Value> = bytes.iter().map(|&b| Value::Number(b.into())).collect();
            Ok(Value::Array(arr))
        }
        3 => {
            let len = usize::try_from(read_argument(input, cursor, ai)?)
                .map_err(|_| anyhow::anyhow!("CBOR text string length overflow"))?;
            let raw = read_slice(input, cursor, len)?;
            let text = std::str::from_utf8(raw)
                .map_err(|_| anyhow::anyhow!("invalid UTF-8 in CBOR text string"))?;
            Ok(Value::String(text.to_owned()))
        }
        4 => {
            let len = usize::try_from(read_argument(input, cursor, ai)?)
                .map_err(|_| anyhow::anyhow!("CBOR array length overflow"))?;
            let rem = input.len().saturating_sub(*cursor);
            if len > rem {
                bail!("CBOR array claims {len} items with only {rem} byte(s) remaining");
            }
            let mut arr = Vec::with_capacity(len.min(1024));
            for _ in 0..len {
                arr.push(decode_item(input, cursor, depth + 1)?);
            }
            Ok(Value::Array(arr))
        }
        5 => {
            let len = usize::try_from(read_argument(input, cursor, ai)?)
                .map_err(|_| anyhow::anyhow!("CBOR map length overflow"))?;
            let rem = input.len().saturating_sub(*cursor);
            if len.saturating_mul(2) > rem {
                bail!("CBOR map claims {len} entries with only {rem} byte(s) remaining");
            }
            let mut map = Map::with_capacity(len.min(1024));
            for _ in 0..len {
                let k = decode_map_key(input, cursor)?;
                let v = decode_item(input, cursor, depth + 1)?;
                map.insert(k, v);
            }
            Ok(Value::Object(map))
        }
        6 => {
            let _tag = read_argument(input, cursor, ai)?;
            decode_item(input, cursor, depth + 1)
        }
        7 => match ai {
            20 => Ok(Value::Bool(false)),
            21 => Ok(Value::Bool(true)),
            22 | 23 => Ok(Value::Null),
            25 => {
                let s = read_slice(input, cursor, 2)?;
                float_to_json(decode_f16(u16::from_be_bytes([s[0], s[1]])))
            }
            26 => {
                let s = read_slice(input, cursor, 4)?;
                let f = f32::from_bits(u32::from_be_bytes([s[0], s[1], s[2], s[3]]));
                float_to_json(f64::from(f))
            }
            27 => {
                let s = read_slice(input, cursor, 8)?;
                let f = f64::from_bits(u64::from_be_bytes([
                    s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
                ]));
                float_to_json(f)
            }
            _ => bail!("unsupported CBOR simple/float additional info {ai}"),
        },
        _ => bail!("unreachable CBOR major type {major}"),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dictionary_matches_contract_v5_exact_indices() {
        assert_eq!(CBOR_KEY_DICT.len(), 48);
        assert_eq!(CBOR_KEY_DICT[0], "jsonrpc");
        assert_eq!(CBOR_KEY_DICT[1], "method");
        assert_eq!(CBOR_KEY_DICT[2], "params");
        assert_eq!(CBOR_KEY_DICT[3], "report");
        assert_eq!(CBOR_KEY_DICT[7], "boot_id");
        assert_eq!(CBOR_KEY_DICT[41], "pve");
        assert_eq!(CBOR_KEY_DICT[42], "ssh_failed");
        assert_eq!(CBOR_KEY_DICT[43], "ssh_alert_ip");
        assert_eq!(CBOR_KEY_DICT[44], "ups");
        assert_eq!(CBOR_KEY_DICT[45], "zfs");
        assert_eq!(CBOR_KEY_DICT[46], "task_id");
        assert_eq!(CBOR_KEY_DICT[47], "latency");
    }

    #[test]
    fn self_described_cbor_roundtrips_rpc_report_and_compresses_keys() {
        let payload = json!({
            "method": "report",
            "params": {
                "boot_id": "abc-123/deadbeef",
                "iface": "eth0",
                "uptime": 86400_u64,
                "cpu": 12.34,
                "load": [0.42, 0.31, 0.19],
                "mem_total": 8589934592_u64,
                "mem_used": 2147483648_u64,
                "tcp": 42,
                "udp": 7,
                "procs": 128,
                "pve": {
                    "lxc_running": 4,
                    "lxc_total": 5,
                    "qemu_running": 2,
                    "qemu_total": 2
                },
                "ssh_failed": 19,
                "ups": {
                    "charge_pct": 100,
                    "load_pct": 18,
                    "power_w": 85,
                    "runtime_secs": 2400,
                    "status": "OL"
                },
                "zfs": [
                    {
                        "alloc": 1099511627776_u64,
                        "health": "ONLINE",
                        "name": "tank",
                        "size": 4398046511104_u64
                    }
                ],
                "custom_extension_key": "preserved-as-utf8",
                "neg_latency": -1,
                "neg_edge": i64::MIN,
                "u64_edge": u64::MAX,
                "flag_true": true,
                "flag_false": false,
                "empty_val": null
            }
        });

        let json_bytes = serde_json::to_vec(&payload).unwrap();
        let cbor_bytes = encode(&payload).unwrap();
        assert!(cbor_bytes.starts_with(&SELF_DESCRIBED_CBOR_PREFIX));
        assert!(
            cbor_bytes.len() < json_bytes.len(),
            "CBOR ({} B) should be more compact than JSON ({} B)",
            cbor_bytes.len(),
            json_bytes.len()
        );

        let decoded = decode(&cbor_bytes).unwrap();
        assert_eq!(decoded, payload);
        // Also verify decoding without the 3-byte self-described tag prefix works.
        assert_eq!(decode(&cbor_bytes[3..]).unwrap(), payload);
    }

    #[test]
    fn decoder_accepts_plain_string_keys_f16_f32_byte_strings_and_rejects_malformed() {
        // Map with 1 plain text key `"cpu"` -> f16 `1.5`, and 1 interned key `28` ("tcp") -> f32 `2.5`.
        let valid_mixed = [
            0xD9, 0xD9, 0xF7, 0xA2, 0x63, b'c', b'p', b'u', 0xF9, 0x3E, 0x00, 0x18, 28, 0xFA,
            0x40, 0x20, 0x00, 0x00,
        ];
        let v = decode(&valid_mixed).unwrap();
        assert_eq!(v["cpu"], 1.5);
        assert_eq!(v["tcp"], 2.5);

        // Byte string (major 2) decodes to JSON byte array.
        let bstr = [0x43, 10, 20, 30];
        assert_eq!(decode(&bstr).unwrap(), json!([10, 20, 30]));

        // Reject empty, truncated, trailing garbage, out-of-range key index, and OOM claims.
        assert!(decode(&[]).is_err());
        assert!(decode(&SELF_DESCRIBED_CBOR_PREFIX).is_err());
        assert!(decode(&[0x01, 0x02]).is_err(), "trailing bytes rejected");
        assert!(decode(&[0xA1, 0x18, 99, 0x01]).is_err(), "out-of-bounds key index rejected");
        assert!(
            decode(&[0x9B, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]).is_err(),
            "oversized array claim rejected without OOM"
        );
        assert!(decode(&[0xF9, 0x7E, 0x00]).is_err(), "NaN f16 rejected");
    }
}
