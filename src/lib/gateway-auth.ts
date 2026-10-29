import crypto from "node:crypto";

export const GATEWAY_PAYMENT_INTENTS_PATH = "/api/gateway/v1/payment-intents";
export const GATEWAY_PAYMENT_INTENTS_RECONCILE_PATH = "/api/gateway/v1/payment-intents/reconcile";
export const GATEWAY_TENANT_ID = "vanta";
export const GATEWAY_SIGNATURE_MAX_AGE_SECONDS = 300;

export function buildGatewayCanonicalMessage({
  method,
  path,
  timestamp,
  nonce,
  idempotencyKey,
  body,
}: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  idempotencyKey: string;
  body: string;
}): string {
  const bodyDigest = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  return [
    method.toUpperCase(),
    path,
    timestamp,
    nonce,
    idempotencyKey,
    bodyDigest,
  ].join("\n");
}

export function signGatewayRequest(
  canonicalMessage: string,
  secret: string,
): string {
  return crypto.createHmac("sha256", secret).update(canonicalMessage, "utf8").digest("hex");
}

export function verifyGatewayRequestSignature({
  method,
  path,
  timestamp,
  nonce,
  idempotencyKey,
  body,
  signature,
  secret,
  now = Date.now(),
}: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  idempotencyKey: string;
  body: string;
  signature: string;
  secret: string;
  now?: number;
}): "valid" | "stale" | "invalid" {
  if (!/^\d{10}$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(signature)) {
    return "invalid";
  }
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    return "invalid";
  }

  const timestampSeconds = Number(timestamp);
  const nowSeconds = Math.floor(now / 1000);
  if (!Number.isSafeInteger(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > GATEWAY_SIGNATURE_MAX_AGE_SECONDS) {
    return "stale";
  }

  const canonicalMessage = buildGatewayCanonicalMessage({
    method,
    path,
    timestamp,
    nonce,
    idempotencyKey,
    body,
  });
  const expected = Buffer.from(signGatewayRequest(canonicalMessage, secret), "hex");
  const provided = Buffer.from(signature, "hex");
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    return "invalid";
  }

  return "valid";
}

export function gatewayRequestFingerprint(input: {
  orderId: string;
  amountMinor: number;
  currency: "GHS";
  customerEmail: string;
  returnUrl: string;
}): string {
  const canonical = JSON.stringify({
    amount_minor: input.amountMinor,
    currency: input.currency,
    customer_email: input.customerEmail,
    order_id: input.orderId,
    return_url: input.returnUrl,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function gatewayDocumentId(value: string): string {
  return crypto.createHash("sha256").update(`${GATEWAY_TENANT_ID}\0${value}`, "utf8").digest("hex");
}
