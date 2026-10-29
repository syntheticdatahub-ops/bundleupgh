import { NextResponse } from "next/server";
import {
  fsGatewayCreateDocument,
  fsGatewayGetDocument,
  fsGatewayUpdateDocumentIfStatus,
} from "@/lib/firestore-rest";
import {
  gatewayDocumentId,
  gatewayRequestFingerprint,
  GATEWAY_PAYMENT_INTENTS_PATH,
  GATEWAY_TENANT_ID,
  verifyGatewayRequestSignature,
} from "@/lib/gateway-auth";
import { hasValidGatewayPaymentEvidence } from "@/lib/gateway-evidence";
import { getGatewayTenantConfig } from "@/lib/gateway-config";
import { initializePaystackTransaction } from "@/lib/paystack";

const MAX_BODY_BYTES = 8192;

type GatewayIntent = {
  id: string;
  tenantId: string;
  tenantOrderId: string;
  amountMinor: number;
  currency: "GHS";
  idempotencyKeyHash: string;
  requestFingerprint: string;
  paystackReference: string;
  status: "INITIALIZING" | "INITIALIZED" | "INITIALIZATION_UNKNOWN" | "PAYMENT_VERIFIED";
  authorizationUrl?: string;
  accessCode?: string;
  paystackTransactionId?: string;
  createdAt: string;
  updatedAt: string;
  updateTime?: string;
};

function responseForIntent(intent: GatewayIntent, idempotent: boolean) {
  if (intent.status === "PAYMENT_VERIFIED") {
    if (!hasValidGatewayPaymentEvidence(intent)) {
      return NextResponse.json(
        {
          intent_id: intent.id,
          reference: intent.paystackReference,
          status: "unresolved",
          error: "Persisted payment verification evidence is incomplete or inconsistent.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({
      intent_id: intent.id,
      reference: intent.paystackReference,
      status: "payment_verified",
      evidence_only: true,
      idempotent,
    });
  }
  if (intent.status === "INITIALIZED" && intent.authorizationUrl) {
    return NextResponse.json({
      intent_id: intent.id,
      reference: intent.paystackReference,
      authorization_url: intent.authorizationUrl,
      status: "initialized",
      idempotent,
    });
  }

  return NextResponse.json(
    {
      intent_id: intent.id,
      reference: intent.paystackReference,
      status: intent.status === "INITIALIZING" ? "initializing" : "initialization_unknown",
      error: "Payment initialization is not yet confirmed. Do not create another payment.",
    },
    { status: 409 },
  );
}

function validateRequestBody(
  value: unknown,
  returnUrlAllowlist: Set<string>,
): {
  orderId: string;
  amountMinor: number;
  currency: "GHS";
  customerEmail: string;
  returnUrl: string;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const allowedFields = new Set(["order_id", "amount_minor", "currency", "customer_email", "return_url"]);
  if (Object.keys(body).some((key) => !allowedFields.has(key))) return null;

  const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
  const customerEmail = typeof body.customer_email === "string" ? body.customer_email.trim().toLowerCase() : "";
  const returnUrl = typeof body.return_url === "string" ? body.return_url.trim() : "";

  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(orderId)) return null;
  if (typeof body.amount_minor !== "number" || !Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) return null;
  if (body.currency !== "GHS") return null;
  if (customerEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) return null;

  let parsedReturnUrl: URL;
  try {
    parsedReturnUrl = new URL(returnUrl);
  } catch {
    return null;
  }
  if (
    parsedReturnUrl.protocol !== "https:" ||
    parsedReturnUrl.username ||
    parsedReturnUrl.password ||
    parsedReturnUrl.hash ||
    parsedReturnUrl.searchParams.has("payment_id") ||
    parsedReturnUrl.toString() !== returnUrl ||
    !returnUrlAllowlist.has(returnUrl)
  ) {
    return null;
  }

  return {
    orderId,
    amountMinor: body.amount_minor,
    currency: "GHS",
    customerEmail,
    returnUrl,
  };
}

async function markInitializationUnknown(intent: GatewayIntent): Promise<void> {
  await fsGatewayUpdateDocumentIfStatus(
    "gateway_payment_intents",
    intent.id,
    "INITIALIZING",
    {
      status: "INITIALIZATION_UNKNOWN",
      outcomeUnknownAt: new Date().toISOString(),
    },
  );
}

export async function POST(request: Request) {
  const { secret, returnUrls: returnUrlAllowlist } = getGatewayTenantConfig();
  if (Buffer.byteLength(secret, "utf8") < 32 || returnUrlAllowlist.size === 0) {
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

  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
    return NextResponse.json({ error: "Invalid gateway authentication headers." }, { status: 401 });
  }

  const signatureResult = verifyGatewayRequestSignature({
    method: "POST",
    path: GATEWAY_PAYMENT_INTENTS_PATH,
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

  const input = validateRequestBody(parsedBody, returnUrlAllowlist);
  if (!input) {
    return NextResponse.json({ error: "Invalid payment-intent request." }, { status: 400 });
  }
  const gatewayCallbackUrl = new URL(input.returnUrl);
  gatewayCallbackUrl.searchParams.append("payment_id", idempotencyKey);
  const normalizedIdempotencyKey = idempotencyKey.toLowerCase();

  const nonceId = gatewayDocumentId(`nonce:${nonce}`);
  let nonceCreated: boolean;
  try {
    nonceCreated = await fsGatewayCreateDocument("gateway_request_nonces", nonceId, {
      tenantId: GATEWAY_TENANT_ID,
      nonceHash: nonceId,
      seenAt: new Date().toISOString(),
    });
  } catch {
    return NextResponse.json({ error: "Unable to establish gateway replay protection." }, { status: 503 });
  }
  if (!nonceCreated) {
    return NextResponse.json({ error: "Gateway request nonce has already been used." }, { status: 409 });
  }

  const intentId = gatewayDocumentId(`idempotency:${normalizedIdempotencyKey}`);
  const idempotencyKeyHash = gatewayDocumentId(`key:${normalizedIdempotencyKey}`);
  const fingerprint = gatewayRequestFingerprint(input);

  try {
    let intent = await fsGatewayGetDocument("gateway_payment_intents", intentId) as GatewayIntent | null;
    if (intent) {
      if (intent.requestFingerprint !== fingerprint) {
        return NextResponse.json({ error: "Idempotency key was already used for a different request." }, { status: 409 });
      }
      return responseForIntent(intent, true);
    }

    const paystackReference = `VANTA-${intentId}`;
    const now = new Date().toISOString();
    const newIntent: GatewayIntent = {
      id: intentId,
      tenantId: GATEWAY_TENANT_ID,
      tenantOrderId: input.orderId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      idempotencyKeyHash,
      requestFingerprint: fingerprint,
      paystackReference,
      status: "INITIALIZING",
      createdAt: now,
      updatedAt: now,
    };

    const created = await fsGatewayCreateDocument("gateway_payment_intents", intentId, newIntent);
    if (!created) {
      intent = await fsGatewayGetDocument("gateway_payment_intents", intentId) as GatewayIntent | null;
      if (!intent) throw new Error("Gateway intent creation conflict could not be resolved.");
      if (intent.requestFingerprint !== fingerprint) {
        return NextResponse.json({ error: "Idempotency key was already used for a different request." }, { status: 409 });
      }
      return responseForIntent(intent, true);
    }

    try {
      const initialized: unknown = await initializePaystackTransaction({
        amountInPesewas: input.amountMinor,
        email: input.customerEmail,
        reference: paystackReference,
        callbackUrl: gatewayCallbackUrl.toString(),
      });
      const providerData = initialized && typeof initialized === "object" && !Array.isArray(initialized)
        ? initialized as Record<string, unknown>
        : null;
      let authorizationUrl: URL | null = null;
      if (typeof providerData?.authorization_url === "string") {
        try {
          authorizationUrl = new URL(providerData.authorization_url);
        } catch {
          authorizationUrl = null;
        }
      }
      if (
        providerData?.reference !== paystackReference ||
        typeof providerData.access_code !== "string" ||
        !providerData.access_code.trim() ||
        !authorizationUrl ||
        authorizationUrl.protocol !== "https:" ||
        authorizationUrl.hostname !== "checkout.paystack.com" ||
        authorizationUrl.username ||
        authorizationUrl.password ||
        authorizationUrl.hash ||
        (providerData.id !== undefined &&
          !(typeof providerData.id === "string" && providerData.id.length > 0) &&
          !(typeof providerData.id === "number" && Number.isSafeInteger(providerData.id) && providerData.id >= 0))
      ) {
        await markInitializationUnknown(newIntent);
        return NextResponse.json(
          {
            intent_id: intentId,
            reference: paystackReference,
            status: "initialization_unknown",
            error: "Payment initialization outcome is not confirmed.",
          },
          { status: 502 },
        );
      }

      const transactionId = typeof providerData.id === "string" || typeof providerData.id === "number"
        ? String(providerData.id)
        : undefined;
      const updateSucceeded = await fsGatewayUpdateDocumentIfStatus(
        "gateway_payment_intents",
        intentId,
        "INITIALIZING",
        {
          status: "INITIALIZED",
          authorizationUrl: authorizationUrl.toString(),
          ...(transactionId ? { paystackTransactionId: transactionId } : {}),
          initializedAt: new Date().toISOString(),
        },
      );
      if (!updateSucceeded) {
        return NextResponse.json(
          {
            intent_id: intentId,
            reference: paystackReference,
            status: "initialization_unknown",
            error: "Payment initialization outcome is not confirmed.",
          },
          { status: 502 },
        );
      }

      return NextResponse.json({
        intent_id: intentId,
        reference: paystackReference,
        authorization_url: authorizationUrl.toString(),
        status: "initialized",
        idempotent: false,
      });
    } catch {
      try {
        await markInitializationUnknown(newIntent);
      } catch {
        console.error("Gateway initialization outcome could not be persisted.");
      }
      return NextResponse.json(
        {
          intent_id: intentId,
          reference: paystackReference,
          status: "initialization_unknown",
          error: "Payment initialization outcome is not confirmed.",
        },
        { status: 502 },
      );
    }
  } catch {
    return NextResponse.json({ error: "Unable to process payment intent." }, { status: 500 });
  }
}
