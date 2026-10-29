import { createPrivateKey, sign, type KeyObject } from "node:crypto";

export type GatewayEvidenceOutcome =
  | "initialized"
  | "pending"
  | "payment_verified"
  | "failed"
  | "unresolved"
  | "not_found";

export type GatewayEvidencePayload = {
  version: 1;
  key_id: string;
  tenant_id: "vanta";
  payment_id: string;
  order_reference: string;
  intent_id: string | null;
  request_nonce: string;
  issued_at: string;
  outcome: GatewayEvidenceOutcome;
  reason?: string;
  provider?: "paystack";
  reference?: string;
  amount_minor?: number;
  currency?: string;
  provider_status?: string;
  verified_at?: string;
  transaction_id?: string | null;
};

export type GatewayEvidenceSigningConfig = {
  keyId: string;
  privateKey: KeyObject;
};

export type SignedGatewayEvidenceEnvelope = {
  payload: string;
  signature: string;
};

export function getGatewayEvidenceSigningConfig(
  env: NodeJS.ProcessEnv = process.env,
): GatewayEvidenceSigningConfig {
  const keyId = env.VANTA_GATEWAY_EVIDENCE_KEY_ID ?? "";
  const encodedKey = env.VANTA_GATEWAY_EVIDENCE_SIGNING_KEY_BASE64 ?? "";
  if (
    !/^[A-Za-z0-9._-]{1,64}$/.test(keyId) ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedKey)
  ) {
    throw new Error("Gateway evidence signing configuration is invalid.");
  }

  const keyBytes = Buffer.from(encodedKey, "base64");
  if (keyBytes.toString("base64") !== encodedKey) {
    throw new Error("Gateway evidence signing configuration is invalid.");
  }

  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({
      key: keyBytes,
      format: "der",
      type: "pkcs8",
    });
  } catch {
    throw new Error("Gateway evidence signing configuration is invalid.");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Gateway evidence signing configuration is invalid.");
  }

  return { keyId, privateKey };
}

export function signGatewayEvidencePayload(
  payload: GatewayEvidencePayload,
  config: GatewayEvidenceSigningConfig,
): SignedGatewayEvidenceEnvelope {
  if (payload.key_id !== config.keyId || payload.version !== 1 || payload.tenant_id !== "vanta") {
    throw new Error("Gateway evidence payload identity is invalid.");
  }
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const signature = sign(null, payloadBytes, config.privateKey);
  return {
    payload: payloadBytes.toString("base64url"),
    signature: signature.toString("base64url"),
  };
}
