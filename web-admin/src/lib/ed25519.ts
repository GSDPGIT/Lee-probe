import { fromBase64Url, toBase64Url } from "./webauthn.ts"

// Standard ASN.1 PKCS#8 v1 prefix wrapping a 32-byte raw Ed25519 private seed (RFC 8410).
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
])

const SESSION_STORAGE_KEY = "lp_ops_ed25519_privkey"

export type OpsAction = "inspect_top" | "restart_unit" | "upgrade_agent"

export type OpsPayload = {
  v: 1
  req_id: string
  action: OpsAction
  target: string
  exp: number
}

export type SignedOpsEnvelope = {
  payload_b64: string
  sig_b64: string
  pubkey_b64: string
}

export type GeneratedOpsKeyPair = {
  pubkeyHex: string
  pubkeyB64: string
  privateKeyPem: string
}

export type LoadedAdminKey = {
  privateKey: CryptoKey
  pubkeyHex: string
  pubkeyB64: string
  pem: string
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0")
  return out
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim().toLowerCase()
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error("无效的十六进制字符串")
  }
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2))
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

/** Normalizes a 32-byte Ed25519 public key (64-char hex or 43/44-char base64/base64url) into lowercase hex. */
export function normalizePubkeyHex(input: string): string {
  const clean = input.trim()
  if (!clean) return ""
  if (/^[0-9a-fA-F]{64}$/.test(clean)) return clean.toLowerCase()
  const raw = fromBase64Url(clean)
  if (raw.length !== 32) throw new Error("Ed25519 公钥长度必须为 32 字节（64 位十六进制或 43 位 Base64URL）")
  return bytesToHex(raw)
}

function toPem(pkcs8: ArrayBuffer | Uint8Array): string {
  const bytes = pkcs8 instanceof Uint8Array ? pkcs8 : new Uint8Array(pkcs8)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  const b64 = btoa(binary)
  const lines = b64.match(/.{1,64}/g) ?? [b64]
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`
}

function parsePrivateKeyBytes(text: string): Uint8Array<ArrayBuffer> {
  const trimmed = text.trim()
  if (!trimmed) throw new Error("请输入管理员 Ed25519 私钥")

  if (trimmed.includes("-----BEGIN")) {
    const body = trimmed
      .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
      .replace(/-----END [A-Z0-9 ]+-----/g, "")
      .replace(/\s+/g, "")
    const raw = fromBase64Url(body)
    return wrapSeedIfNeeded(raw)
  }

  if (/^[0-9a-fA-F]{64}$/.test(trimmed) || /^[0-9a-fA-F]{96}$/.test(trimmed)) {
    return wrapSeedIfNeeded(hexToBytes(trimmed))
  }

  return wrapSeedIfNeeded(fromBase64Url(trimmed.replace(/\s+/g, "")))
}

function wrapSeedIfNeeded(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  if (bytes.length === 32) {
    const pkcs8 = new Uint8Array(new ArrayBuffer(48))
    pkcs8.set(ED25519_PKCS8_PREFIX, 0)
    pkcs8.set(bytes, 16)
    return pkcs8
  }
  return bytes
}

export async function generateEd25519KeyPair(): Promise<GeneratedOpsKeyPair> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", kp.privateKey)
  return {
    pubkeyHex: bytesToHex(rawPub),
    pubkeyB64: toBase64Url(rawPub),
    privateKeyPem: toPem(pkcs8),
  }
}

export async function importEd25519PrivateKey(rawText: string): Promise<LoadedAdminKey> {
  const pkcs8 = parsePrivateKeyBytes(rawText)
  let privateKey: CryptoKey
  try {
    privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"])
  } catch {
    throw new Error("无法解析 Ed25519 私钥，请确认粘贴的是正确的 PEM 或 Base64/Hex 私钥")
  }
  const jwk = await crypto.subtle.exportKey("jwk", privateKey)
  if (!jwk.x) throw new Error("无法从私钥导出对应的 Ed25519 公钥参数")
  const pubBytes = fromBase64Url(jwk.x)
  return {
    privateKey,
    pubkeyB64: jwk.x,
    pubkeyHex: bytesToHex(pubBytes),
    pem: toPem(pkcs8),
  }
}

export function randomReqId(): string {
  const buf = new Uint8Array(8)
  crypto.getRandomValues(buf)
  return bytesToHex(buf)
}

export async function signOpsAction(
  key: LoadedAdminKey,
  action: OpsAction,
  target = "",
  ttlSeconds = 120,
  nowUnix = Math.floor(Date.now() / 1000),
): Promise<{ payload: OpsPayload; envelope: SignedOpsEnvelope }> {
  const payload: OpsPayload = {
    v: 1,
    req_id: randomReqId(),
    action,
    target,
    exp: nowUnix + ttlSeconds,
  }
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload))
  const sigBuf = await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, payloadBytes)
  return {
    payload,
    envelope: {
      payload_b64: toBase64Url(payloadBytes),
      sig_b64: toBase64Url(sigBuf),
      pubkey_b64: key.pubkeyB64,
    },
  }
}

export async function verifyOpsEnvelope(envelope: SignedOpsEnvelope): Promise<OpsPayload> {
  const pubBytes = fromBase64Url(envelope.pubkey_b64)
  const pubKey = await crypto.subtle.importKey("raw", pubBytes, { name: "Ed25519" }, false, ["verify"])
  const payloadBytes = fromBase64Url(envelope.payload_b64)
  const sigBytes = fromBase64Url(envelope.sig_b64)
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, pubKey, sigBytes, payloadBytes)
  if (!ok) throw new Error("Ed25519 签名验证失败")
  return JSON.parse(new TextDecoder().decode(payloadBytes)) as OpsPayload
}

export function saveSessionPrivateKey(pem: string): void {
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, pem)
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function readSessionPrivateKey(): string {
  try {
    return sessionStorage.getItem(SESSION_STORAGE_KEY) ?? ""
  } catch {
    return ""
  }
}

export function clearSessionPrivateKey(): void {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY)
  } catch {
    // Ignore
  }
}
