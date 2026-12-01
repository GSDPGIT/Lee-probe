/// <reference types="node" />
import assert from "node:assert/strict"
import {
  bytesToHex,
  generateEd25519KeyPair,
  hexToBytes,
  importEd25519PrivateKey,
  normalizePubkeyHex,
  signOpsAction,
  verifyOpsEnvelope,
} from "./ed25519.ts"
import { toBase64Url } from "./webauthn.ts"

// 1. Keypair generation, PEM import & pubkey normalization
{
  const kp = await generateEd25519KeyPair()
  assert.match(kp.pubkeyHex, /^[0-9a-f]{64}$/)
  assert.equal(kp.pubkeyB64.length, 43)
  assert.ok(kp.privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----"))

  assert.equal(normalizePubkeyHex(kp.pubkeyHex.toUpperCase()), kp.pubkeyHex)
  assert.equal(normalizePubkeyHex(kp.pubkeyB64), kp.pubkeyHex)
  assert.equal(normalizePubkeyHex(""), "")
  assert.throws(() => normalizePubkeyHex("abcd1234"), /32 字节/)

  const loaded = await importEd25519PrivateKey(kp.privateKeyPem)
  assert.equal(loaded.pubkeyHex, kp.pubkeyHex)
  assert.equal(loaded.pubkeyB64, kp.pubkeyB64)

  // 2. Sign & verify OpsPayload matching contract_v4.md §1.3
  const { payload, envelope } = await signOpsAction(loaded, "restart_unit", "docker:nginx-proxy", 120, 1764615000)
  assert.equal(payload.v, 1)
  assert.equal(payload.action, "restart_unit")
  assert.equal(payload.target, "docker:nginx-proxy")
  assert.equal(payload.exp, 1764615120)
  assert.match(payload.req_id, /^[0-9a-f]{16}$/)

  const verified = await verifyOpsEnvelope(envelope)
  assert.deepEqual(verified, payload)

  // Tampered payload must fail Ed25519 signature verification
  const forgedBytes = new TextEncoder().encode(JSON.stringify({ ...payload, action: "upgrade_agent" }))
  await assert.rejects(
    () => verifyOpsEnvelope({ ...envelope, payload_b64: toBase64Url(forgedBytes) }),
    /签名验证失败/,
  )
}

// 3. Raw 32-byte hex seed import support
{
  const seedHex = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
  assert.equal(bytesToHex(hexToBytes(seedHex)), seedHex)
  const fromSeed = await importEd25519PrivateKey(seedHex)
  assert.match(fromSeed.pubkeyHex, /^[0-9a-f]{64}$/)
  const signed = await signOpsAction(fromSeed, "inspect_top", "")
  const verified = await verifyOpsEnvelope(signed.envelope)
  assert.equal(verified.action, "inspect_top")
}

console.log("Ed25519 zero-trust keygen, import, signing and anti-tamper checks passed")
