//! Pure-Rust RFC 8949 Self-Described CBOR wire codec (`0xD9, 0xD9, 0xF7` tag 55799)
//! with compact integer-interned map keys (`CBOR_KEY_DICT`) for WebSocket binary frames.

use anyhow::{bail, Result};
use serde_json::{Map, Number, Value};

/// Standard RFC 8949 Self-Described CBOR Tag `55799` (`0xd9f7`) 3-byte prefix.
pub const SELF_DESCRIBED_CBOR_PREFIX: [u8; 3] = [0xD9, 0xD9, 0xF7];

/// Maximum container nesting depth accepted during CBOR encoding and decoding.
const MAX_DEPTH: usize = 32;

/// Shared compact key dictionary (`0..48`). Map keys matching an entry encode as
/// CBOR unsigned integer `idx` (`0..=47`); all other keys encode as UTF-8 text strings.
pub const CBOR_KEY_DICT: &[&str] = &[
    "jsonrpc", "method", "params", "report", "hello", "ping_result", "ops_result",
    "boot_id", "iface", "uptime", "cpu", "cpu_steal", "cpu_iowait", "load",
    "mem_total", "mem_used", "mem_cached", "swap_total", "swap_used",
    "disk_total", "disk_used", "disk_read", "disk_write", "disks",
    "net_rx_total", "net_tx_total", "net_rx", "net_tx",
    "tcp", "udp", "procs", "temp", "oom_kills",
    "containers_running", "containers_total", "containers",
    "gpus", "smart", "routes", "services", "unlocks",
    "pve", "ssh_failed", "ssh_alert_ip", "ups", "zfs",
    "task_id", "latency",
];

fn key_to_index(key: &str) -> Option<usize> {
    CBOR_KEY_DICT.iter().position(|&k| k == key)
}

/// Encodes `val` as Self-Described CBOR (`0xD9, 0xD9, 0xF7` + item) into `out`.
pub fn encode_into(val: &Value, out: &mut Vec<u8>) -> Result<()> {
    out.extend_from_slice(&SELF_DESCRIBED_CBOR_PREFIX);
    encode_item(val, out, 0)
}

/// Encodes `val` as a newly allocated Self-Described CBOR byte vector.
pub fn encode(val: &Value) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(256);
    encode_into(val, &mut out)?;
    Ok(out)
}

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

fn write_type_len(out: &mut Vec<u8>, major: u8, val: u64) {
    let mt = major << 5;
    if val < 24 {
        out.push(mt | (val as u8));
    } else if val <= u64::from(u8::MAX) {
        out.push(mt | 24);
        out.push(val as u8);
    } else if val <= u64::from(u16::MAX) {
        out.push(mt | 25);
        out.extend_from_slice(&(val as u16).to_be_bytes());
    } else if val <= u64::from(u32::MAX) {
        out.push(mt | 26);
        out.extend_from_slice(&(val as u32).to_be_bytes());
    } else {
        out.push(mt | 27);
        out.extend_from_slice(&val.to_be_bytes());
    }
}

fn encode_str(s: &str, out: &mut Vec<u8>) {
    write_type_len(out, 3, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

fn encode_item(val: &Value, out: &mut Vec<u8>, depth: usize) -> Result<()> {
    if depth > MAX_DEPTH {
        bail!("CBOR nesting depth exceeded {MAX_DEPTH}");
    }
    match val {
        Value::Null => out.push(0xf6),
        Value::Bool(false) => out.push(0xf4),
        Value::Bool(true) => out.push(0xf5),
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                write_type_len(out, 0, u);
            } else if let Some(i) = n.as_i64() {
                if i >= 0 {
                    write_type_len(out, 0, i as u64);
                } else {
                    // RFC 8949 major type 1 encodes `-1 - n`, which equals `!i` in two's complement.
                    write_type_len(out, 1, (!i) as u64);
                }
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    bail!("non-finite float cannot be encoded in JSON-compatible CBOR");
                }
                out.push(0xfb);
                out.extend_from_slice(&f.to_bits().to_be_bytes());
            } else {
                bail!("unsupported JSON number representation");
            }
        }
        Value::String(s) => encode_str(s, out),
        Value::Array(arr) => {
            write_type_len(out, 4, arr.len() as u64);
            for elem in arr {
                encode_item(elem, out, depth + 1)?;
            }
        }
        Value::Object(map) => {
            write_type_len(out, 5, map.len() as u64);
            for (k, v) in map {
                if let Some(idx) = key_to_index(k) {
                    write_type_len(out, 0, idx as u64);
                } else {
                    encode_str(k, out);
                }
                encode_item(v, out, depth + 1)?;
            }
        }
    }
    Ok(())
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

fn decode_f16(bits: u16) -> f64 {
    let sign_bit = u64::from(bits & 0x8000) << 48;
    let exp = (bits >> 10) & 0x1f;
    let mant = bits & 0x03ff;
    if exp == 0 {
        if mant == 0 {
            f64::from_bits(sign_bit)
        } else {
            let sign = if sign_bit != 0 { -1.0 } else { 1.0 };
            sign * f64::from(mant) * (1.0 / 16_777_216.0)
        }
    } else if exp == 31 {
        if mant == 0 {
            if sign_bit != 0 { f64::NEG_INFINITY } else { f64::INFINITY }
        } else {
            f64::NAN
        }
    } else {
        let exp64 = (u64::from(exp) + 1023 - 15) << 52;
        let mant64 = u64::from(mant) << 42;
        f64::from_bits(sign_bit | exp64 | mant64)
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
