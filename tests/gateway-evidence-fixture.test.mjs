import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { test } from "node:test";
import { gatewayDocumentId } from "../src/lib/gateway-auth.ts";
import { signGatewayEvidencePayload } from "../src/lib/gateway-evidence-signature.ts";

const keyId = [
  "bundleup-disposable-test",
  new Date().toISOString().slice(0, 10),
  randomBytes(4).toString("hex"),
].join("-");
const paymentId = "3c6a3be3-0d77-4fa2-95c7-493810d58343";
const expectedIntentId =
  "4573b97781484ea4c13e2d76f7e2389a95b9a09e67c31a0f19df1ae74e59d624";

function decodeCanonicalBase64url(value) {
  assert.match(value, /^[A-Za-z0-9_-]+$/);
  const decoded = Buffer.from(value, "base64url");
  assert.equal(decoded.toString("base64url"), value);
  return decoded;
}

test("disposable evidence fixture derives intent ID and signs exact payload bytes", (t) => {
  const keyPair = generateKeyPairSync("ed25519");
  const publicKeyPem = keyPair.publicKey.export({ format: "pem", type: "spki" });
  const intentId = gatewayDocumentId(`idempotency:${paymentId.toLowerCase()}`);
  assert.equal(intentId, expectedIntentId);

  const issuedAt = new Date().toISOString();
  const payload = {
    version: 1,
    key_id: keyId,
    tenant_id: "vanta",
    payment_id: paymentId,
    order_reference: "VNT-FIXTURE-001",
    intent_id: intentId,
    request_nonce: "bundleup-fixture-nonce-0001",
    issued_at: issuedAt,
    outcome: "payment_verified",
    provider: "paystack",
    reference: `VANTA-${intentId}`,
    amount_minor: 1250,
    currency: "GHS",
    provider_status: "success",
    verified_at: issuedAt,
    transaction_id: "fixture-transaction-001",
  };
  const envelope = signGatewayEvidencePayload(payload, {
    keyId,
    privateKey: keyPair.privateKey,
  });
  const payloadBytes = decodeCanonicalBase64url(envelope.payload);
  const signatureBytes = decodeCanonicalBase64url(envelope.signature);
  const publicKey = keyPair.publicKey;

  assert.equal(payloadBytes.toString("utf8"), JSON.stringify(payload));
  assert.equal(signatureBytes.length, 64);
  assert.equal(verify(null, payloadBytes, publicKey, signatureBytes), true);

  const decodedPayload = JSON.parse(payloadBytes.toString("utf8"));
  assert.equal(decodedPayload.key_id, keyId);
  assert.equal(decodedPayload.payment_id, paymentId);
  assert.equal(decodedPayload.intent_id, expectedIntentId);
  assert.equal(decodedPayload.reference, `VANTA-${expectedIntentId}`);

  const tamperedPayloadBytes = Buffer.from(payloadBytes);
  tamperedPayloadBytes[0] ^= 1;
  assert.equal(verify(null, tamperedPayloadBytes, publicKey, signatureBytes), false);

  const unrelatedKeyPair = generateKeyPairSync("ed25519");
  assert.equal(verify(null, payloadBytes, unrelatedKeyPair.publicKey, signatureBytes), false);

  t.diagnostic(JSON.stringify({
    key_id: keyId,
    public_key: publicKeyPem,
    envelope,
  }));
});
