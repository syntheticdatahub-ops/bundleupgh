import { NextResponse } from "next/server";
import {
  fsGatewayCreateDocument,
  fsGatewayGetDocument,
  fsGatewayUpdateDocumentIfStatus,
} from "@/lib/firestore-rest";
import {
  gatewayDocumentId,
  GATEWAY_PAYMENT_INTENTS_RECONCILE_PATH,
  GATEWAY_TENANT_ID,
  verifyGatewayRequestSignature,
} from "@/lib/gateway-auth";
import { hasValidGatewayPaymentEvidence } from "@/lib/gateway-evidence";
import {
  getGatewayEvidenceSigningConfig,
  signGatewayEvidencePayload,
  type GatewayEvidenceOutcome,
  type GatewayEvidencePayload,
  type GatewayEvidenceSigningConfig,
} from "@/lib/gateway-evidence-signature";
import { getGatewayTenantConfig } from "@/lib/gateway-config";
import { verifyPaystackTransaction } from "@/lib/paystack";

const MAX_BODY_BYTES = 1024;
const INTENT_STATES = ["INITIALIZING", "INITIALIZED", "INITIALIZATION_UNKNOWN"] as const;
const PAYMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTENT_ID_PATTERN = /^[0-9a-f]{64}$/;

type ReconciliationIntent = {
  id: string;
  tenantId: string;
  tenantOrderId: string;
  amountMinor: number;
  currency: "GHS";
  idempotencyKeyHash: string;
  paystackReference: string;
  status: string;
  providerVerificationStatus?: unknown;
  providerReference?: unknown;
  providerAmountMinor?: unknown;
  providerCurrency?: unknown;
  providerVerifiedAt?: unknown;
  paystackTransactionId?: unknown;
};

type ReconciliationRequest = {
  tenantId: "vanta";
  paymentId: string;
  orderReference: string;
  amountMinor: number;
  currency: "GHS";
  intentId?: string;
};

function signedResponse(
  input: ReconciliationRequest,
  requestNonce: string,
  config: GatewayEvidenceSigningConfig,
  outcome: GatewayEvidenceOutcome,
  intentId: string | null,
  fields: Partial<GatewayEvidencePayload> = {},
) {
  const payload: GatewayEvidencePayload = {
    version: 1,
    key_id: config.keyId,
    tenant_id: input.tenantId,
    payment_id: input.paymentId,
    order_reference: input.orderReference,
    intent_id: intentId,
    request_nonce: requestNonce,
    issued_at: new Date().toISOString(),
    outcome,
    ...fields,
  };
  try {
    return NextResponse.json(signGatewayEvidencePayload(payload, config));
  } catch {
    return NextResponse.json({ error: "Unable to sign gateway evidence response." }, { status: 503 });
  }
}

function validRequestBody(value: unknown): ReconciliationRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const allowedFields = new Set([
    "tenant_id",
    "payment_id",
    "order_reference",
    "amount_minor",
    "currency",
    "intent_id",
  ]);
  if (Object.keys(body).some((key) => !allowedFields.has(key))) return null;
  if (
    body.tenant_id !== GATEWAY_TENANT_ID ||
    typeof body.payment_id !== "string" ||
    !PAYMENT_ID_PATTERN.test(body.payment_id) ||
    typeof body.order_reference !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(body.order_reference) ||
    typeof body.amount_minor !== "number" ||
    !Number.isSafeInteger(body.amount_minor) ||
    body.amount_minor <= 0 ||
    body.currency !== "GHS" ||
    (body.intent_id !== undefined &&
      (typeof body.intent_id !== "string" || !INTENT_ID_PATTERN.test(body.intent_id)))
  ) {
    return null;
  }
  return {
    tenantId: GATEWAY_TENANT_ID,
    paymentId: body.payment_id.toLowerCase(),
    orderReference: body.order_reference,
    amountMinor: body.amount_minor,
    currency: "GHS",
    ...(typeof body.intent_id === "string" ? { intentId: body.intent_id } : {}),
  };
}

function validProviderTerms(result: Record<string, unknown>, intent: ReconciliationIntent): boolean {
  return result.reference === intent.paystackReference
    && typeof result.amount === "number"
    && Number.isSafeInteger(result.amount)
    && result.amount === intent.amountMinor
    && typeof result.currency === "string"
    && result.currency.toUpperCase() === intent.currency;
}

function validProviderTransactionId(value: unknown): boolean {
  return value === undefined
    || (typeof value === "string" && value.length > 0)
    || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function providerEvidenceFields(
  intent: ReconciliationIntent,
  result: Record<string, unknown>,
  verifiedAt: string,
): Partial<GatewayEvidencePayload> {
  return {
    provider: "paystack",
    reference: intent.paystackReference,
    amount_minor: intent.amountMinor,
    currency: intent.currency,
    provider_status: String(result.status).toLowerCase(),
    verified_at: verifiedAt,
    transaction_id: typeof result.id === "string" || typeof result.id === "number"
      ? String(result.id)
      : null,
  };
}

function persistedEvidenceFields(intent: ReconciliationIntent): Partial<GatewayEvidencePayload> {
  return {
    provider: "paystack",
    reference: intent.providerReference as string,
    amount_minor: intent.providerAmountMinor as number,
    currency: intent.providerCurrency as string,
    provider_status: intent.providerVerificationStatus as string,
    verified_at: intent.providerVerifiedAt as string,
    transaction_id: typeof intent.paystackTransactionId === "string"
      ? intent.paystackTransactionId
      : null,
  };
}

async function loadVerifiedIntent(intentId: string): Promise<ReconciliationIntent | null> {
  return await fsGatewayGetDocument(
    "gateway_payment_intents",
    intentId,
  ) as ReconciliationIntent | null;
}

function matchesRequest(
  intent: ReconciliationIntent,
  intentId: string,
  input: ReconciliationRequest,
): boolean {
  return intent.id === intentId
    && intent.tenantId === GATEWAY_TENANT_ID
    && intent.idempotencyKeyHash === gatewayDocumentId(`key:${input.paymentId}`)
    && intent.tenantOrderId === input.orderReference
    && intent.amountMinor === input.amountMinor
    && intent.currency === input.currency
    && (!input.intentId || input.intentId === intentId);
}

async function responseFromPersistedEvidence(
  intent: ReconciliationIntent,
  input: ReconciliationRequest,
  requestNonce: string,
  config: GatewayEvidenceSigningConfig,
) {
  if (!hasValidGatewayPaymentEvidence(intent)) {
    return signedResponse(input, requestNonce, config, "unresolved", intent.id, {
      reason: "invalid_persisted_evidence",
    });
  }
  return signedResponse(
    input,
    requestNonce,
    config,
    "payment_verified",
    intent.id,
    persistedEvidenceFields(intent),
  );
}

export async function POST(request: Request) {
  const { secret } = getGatewayTenantConfig();
  if (Buffer.byteLength(secret, "utf8") < 32) {
    return NextResponse.json({ error: "Gateway tenant is not configured." }, { status: 503 });
  }

  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Request body is too large." }, { status: 413 });
  }
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Request body is too large." }, { status: 413 });
  }

  const timestamp = request.headers.get("x-vanta-timestamp") ?? "";
  const nonce = request.headers.get("x-vanta-nonce") ?? "";
  const signature = request.headers.get("x-vanta-signature") ?? "";
  const idempotencyKey = request.headers.get("idempotency-key")?.trim() ?? "";
  if (
    !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) ||
    !PAYMENT_ID_PATTERN.test(idempotencyKey)
  ) {
    return NextResponse.json({ error: "Invalid gateway authentication headers." }, { status: 401 });
  }

  const signatureResult = verifyGatewayRequestSignature({
    method: "POST",
    path: GATEWAY_PAYMENT_INTENTS_RECONCILE_PATH,
    timestamp,
    nonce,
    idempotencyKey,
    body: rawBody,
    signature,
    secret,
  });
  if (signatureResult !== "valid") {
    return NextResponse.json(
      { error: signatureResult === "stale" ? "Gateway request timestamp is stale." : "Invalid gateway signature." },
      { status: 401 },
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const input = validRequestBody(parsedBody);
  if (!input || input.paymentId !== idempotencyKey.toLowerCase()) {
    return NextResponse.json({ error: "Invalid reconciliation request." }, { status: 400 });
  }

  let signingConfig: GatewayEvidenceSigningConfig;
  try {
    signingConfig = getGatewayEvidenceSigningConfig();
  } catch {
    return NextResponse.json({ error: "Gateway evidence signing is not configured." }, { status: 503 });
  }

  const nonceId = gatewayDocumentId(`nonce:${nonce}`);
  try {
    const nonceCreated = await fsGatewayCreateDocument("gateway_request_nonces", nonceId, {
      tenantId: GATEWAY_TENANT_ID,
      nonceHash: nonceId,
      seenAt: new Date().toISOString(),
    });
    if (!nonceCreated) {
      return NextResponse.json({ error: "Gateway request nonce has already been used." }, { status: 409 });
    }
  } catch {
    return NextResponse.json({ error: "Unable to establish gateway replay protection." }, { status: 503 });
  }

  const intentId = gatewayDocumentId(`idempotency:${input.paymentId}`);
  let intent: ReconciliationIntent | null;
  try {
    intent = await loadVerifiedIntent(intentId);
  } catch {
    return signedResponse(input, nonce, signingConfig, "unresolved", null, {
      reason: "intent_lookup_unavailable",
    });
  }
  if (!intent) {
    return signedResponse(input, nonce, signingConfig, "not_found", null, {
      reason: "intent_not_found",
    });
  }
  if (!matchesRequest(intent, intentId, input)) {
    return signedResponse(input, nonce, signingConfig, "unresolved", null, {
      reason: "intent_identity_mismatch",
    });
  }

  if (intent.status === "PAYMENT_VERIFIED") {
    return responseFromPersistedEvidence(intent, input, nonce, signingConfig);
  }
  if (!INTENT_STATES.includes(intent.status as (typeof INTENT_STATES)[number])) {
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "intent_state_unresolved",
    });
  }
  if (
    typeof intent.paystackReference !== "string" ||
    !intent.paystackReference ||
    !Number.isSafeInteger(intent.amountMinor) ||
    intent.amountMinor <= 0 ||
    intent.currency !== "GHS"
  ) {
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "invalid_stored_intent",
    });
  }

  let verification: unknown;
  try {
    verification = await verifyPaystackTransaction(intent.paystackReference);
  } catch {
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "provider_unavailable",
    });
  }
  if (!verification || typeof verification !== "object" || Array.isArray(verification)) {
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "invalid_provider_response",
    });
  }

  const result = verification as Record<string, unknown>;
  if (
    typeof result.status !== "string" ||
    !validProviderTerms(result, intent) ||
    !validProviderTransactionId(result.id)
  ) {
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "provider_terms_or_response_mismatch",
    });
  }

  const providerStatus = result.status.toLowerCase();
  if (providerStatus === "pending" || providerStatus === "failed") {
    return signedResponse(
      input,
      nonce,
      signingConfig,
      providerStatus,
      intent.id,
      providerEvidenceFields(intent, result, new Date().toISOString()),
    );
  }
  if (providerStatus === "ongoing" && intent.status === "INITIALIZED") {
    return signedResponse(
      input,
      nonce,
      signingConfig,
      "initialized",
      intent.id,
      providerEvidenceFields(intent, result, new Date().toISOString()),
    );
  }
  if (providerStatus !== "success") {
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "payment_not_confirmed",
    });
  }

  const verifiedAt = new Date().toISOString();
  const updateData = {
    status: "PAYMENT_VERIFIED",
    providerVerificationStatus: "success",
    providerReference: result.reference as string,
    providerAmountMinor: result.amount as number,
    providerCurrency: (result.currency as string).toUpperCase(),
    providerVerifiedAt: verifiedAt,
    ...(typeof result.id === "string" || typeof result.id === "number"
      ? { paystackTransactionId: String(result.id) }
      : {}),
  };
  let updated = false;
  try {
    updated = await fsGatewayUpdateDocumentIfStatus(
      "gateway_payment_intents",
      intent.id,
      intent.status,
      updateData,
    );
  } catch {
    try {
      const latest = await loadVerifiedIntent(intent.id);
      if (
        latest &&
        matchesRequest(latest, intent.id, input) &&
        latest.status === "PAYMENT_VERIFIED" &&
        hasValidGatewayPaymentEvidence(latest)
      ) {
        return responseFromPersistedEvidence(latest, input, nonce, signingConfig);
      }
      if (
        latest &&
        matchesRequest(latest, intent.id, input) &&
        latest.status === "PAYMENT_VERIFIED"
      ) {
        return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
          reason: "invalid_persisted_evidence",
        });
      }
    } catch {
      return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
        reason: "evidence_persistence_unconfirmed",
      });
    }
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "evidence_persistence_unconfirmed",
    });
  }

  if (!updated) {
    try {
      const latest = await loadVerifiedIntent(intent.id);
      if (
        latest &&
        matchesRequest(latest, intent.id, input) &&
        latest.status === "PAYMENT_VERIFIED" &&
        hasValidGatewayPaymentEvidence(latest)
      ) {
        return responseFromPersistedEvidence(latest, input, nonce, signingConfig);
      }
      if (
        latest &&
        matchesRequest(latest, intent.id, input) &&
        latest.status === "PAYMENT_VERIFIED"
      ) {
        return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
          reason: "invalid_persisted_evidence",
        });
      }
    } catch {
      return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
        reason: "evidence_persistence_unconfirmed",
      });
    }
    return signedResponse(input, nonce, signingConfig, "unresolved", intent.id, {
      reason: "state_changed",
    });
  }

  return signedResponse(
    input,
    nonce,
    signingConfig,
    "payment_verified",
    intent.id,
    {
      provider: "paystack",
      reference: result.reference as string,
      amount_minor: result.amount as number,
      currency: (result.currency as string).toUpperCase(),
      provider_status: "success",
      verified_at: verifiedAt,
      transaction_id: typeof result.id === "string" || typeof result.id === "number"
        ? String(result.id)
        : null,
    },
  );
}
