/**
 * POST /api/payments/webhook
 *
 * Paystack webhook endpoint.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  fsGatewayFindIntentsByReference,
  fsGatewayGetDocument,
  fsGatewayUpdateDocumentIfStatus,
  fsUpdate,
  fsConditionalClaimPayment,
  fsConditionalUpdateUnlessSuccessful,
} from "@/lib/firestore-rest";
import { getOrderByProviderReference, getPaymentByOrderId } from "@/lib/orders";
import { processFulfillment } from "@/lib/fulfillment";
import {
  getPaystackSecretKey,
  verifyPaystackSignature,
  verifyPaystackTransaction,
} from "@/lib/paystack";
import { classifyPaystackChargeSuccess } from "@/lib/payment-safety";
import { GATEWAY_TENANT_ID } from "@/lib/gateway-auth";
import { hasValidGatewayPaymentEvidence } from "@/lib/gateway-evidence";

const RECONCILABLE_GATEWAY_STATES = [
  "INITIALIZING",
  "INITIALIZED",
  "INITIALIZATION_UNKNOWN",
] as const;

type GatewayWebhookIntent = Record<string, unknown> & { id: string };

function hasValidGatewayIntentIdentity(
  intent: GatewayWebhookIntent,
  reference: string,
): boolean {
  return (
    /^[0-9a-f]{64}$/.test(intent.id) &&
    intent.tenantId === GATEWAY_TENANT_ID &&
    intent.tenantOrderId !== undefined &&
    typeof intent.tenantOrderId === "string" &&
    intent.tenantOrderId.length > 0 &&
    intent.paystackReference === reference &&
    intent.paystackReference === `VANTA-${intent.id}` &&
    Number.isSafeInteger(intent.amountMinor) &&
    (intent.amountMinor as number) > 0 &&
    intent.currency === "GHS"
  );
}

function gatewayUnavailable(reason: string) {
  return NextResponse.json(
    { received: false, status: "unresolved", reason },
    { status: 503 },
  );
}

function verifiedGatewayAcknowledgement(idempotent: boolean) {
  return NextResponse.json({
    received: true,
    status: "payment_verified",
    evidence_only: true,
    idempotent,
  });
}

async function reloadVerifiedGatewayIntent(intentId: string): Promise<boolean> {
  const latest = await fsGatewayGetDocument("gateway_payment_intents", intentId);
  return Boolean(
    latest &&
      latest.id === intentId &&
      hasValidGatewayIntentIdentity(latest as GatewayWebhookIntent, `VANTA-${intentId}`) &&
      hasValidGatewayPaymentEvidence(latest),
  );
}

async function processGatewayWebhook(
  intent: GatewayWebhookIntent,
  reference: string,
  event: unknown,
) {
  if (!hasValidGatewayIntentIdentity(intent, reference)) {
    return NextResponse.json(
      { received: false, error: "Gateway payment intent is inconsistent." },
      { status: 409 },
    );
  }

  if (intent.status === "PAYMENT_VERIFIED") {
    return hasValidGatewayPaymentEvidence(intent)
      ? verifiedGatewayAcknowledgement(true)
      : gatewayUnavailable("persisted_evidence_invalid");
  }

  if (!RECONCILABLE_GATEWAY_STATES.includes(intent.status as (typeof RECONCILABLE_GATEWAY_STATES)[number])) {
    return gatewayUnavailable("intent_state_unresolved");
  }

  if (event === "charge.failed") {
    return gatewayUnavailable("failure_event_does_not_settle_gateway_intent");
  }
  if (event !== "charge.success") {
    return NextResponse.json({ received: true, ignored: true });
  }

  let verification: unknown;
  try {
    verification = await verifyPaystackTransaction(reference);
  } catch {
    return gatewayUnavailable("provider_verification_unavailable");
  }
  if (!verification || typeof verification !== "object" || Array.isArray(verification)) {
    return gatewayUnavailable("provider_verification_invalid");
  }

  const result = verification as Record<string, unknown>;
  if (typeof result.status !== "string" || result.status.toLowerCase() !== "success") {
    return gatewayUnavailable("provider_payment_unconfirmed");
  }
  if (
    result.reference !== reference ||
    typeof result.amount !== "number" ||
    !Number.isSafeInteger(result.amount) ||
    result.amount !== intent.amountMinor ||
    typeof result.currency !== "string" ||
    result.currency.toUpperCase() !== intent.currency ||
    (result.id !== undefined &&
      !(typeof result.id === "string" && result.id.length > 0) &&
      !(typeof result.id === "number" && Number.isSafeInteger(result.id) && result.id >= 0))
  ) {
    return gatewayUnavailable("provider_terms_mismatch");
  }

  try {
    const updated = await fsGatewayUpdateDocumentIfStatus(
      "gateway_payment_intents",
      intent.id,
      intent.status as string,
      {
        status: "PAYMENT_VERIFIED",
        providerVerificationStatus: "success",
        providerReference: reference,
        providerAmountMinor: result.amount,
        providerCurrency: result.currency.toUpperCase(),
        providerVerifiedAt: new Date().toISOString(),
        ...(typeof result.id === "string" || typeof result.id === "number"
          ? { paystackTransactionId: String(result.id) }
          : {}),
      },
    );
    if (updated) {
      if (await reloadVerifiedGatewayIntent(intent.id)) {
        return verifiedGatewayAcknowledgement(false);
      }
      return gatewayUnavailable("evidence_persistence_unconfirmed");
    }
  } catch {
    try {
      if (await reloadVerifiedGatewayIntent(intent.id)) {
        return verifiedGatewayAcknowledgement(true);
      }
    } catch {
      return gatewayUnavailable("evidence_persistence_unconfirmed");
    }
    return gatewayUnavailable("evidence_persistence_unconfirmed");
  }

  try {
    if (await reloadVerifiedGatewayIntent(intent.id)) {
      return verifiedGatewayAcknowledgement(true);
    }
  } catch {
    return gatewayUnavailable("evidence_persistence_unconfirmed");
  }
  return gatewayUnavailable("intent_state_changed");
}

export async function POST(request: NextRequest) {
  const signature = request.headers.get("x-paystack-signature");
  const rawBody = await request.text();

  if (!signature) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  const secret = getPaystackSecretKey();
  if (!secret) {
    console.error("PAYSTACK_SECRET_KEY is not configured");
    return NextResponse.json({ error: "Webhook not configured" }, { status: 500 });
  }

  const isValid = verifyPaystackSignature(rawBody, signature, secret);
  if (!isValid) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const { event, data } = payload;
  const reference = typeof data?.reference === "string" ? data.reference : "";

  if (!reference) {
    return NextResponse.json({ error: "Missing Paystack reference" }, { status: 400 });
  }

  let gatewayIntents: Array<GatewayWebhookIntent>;
  try {
    gatewayIntents = await fsGatewayFindIntentsByReference(reference) as Array<GatewayWebhookIntent>;
  } catch {
    return gatewayUnavailable("gateway_intent_lookup_failed");
  }
  if (gatewayIntents.length > 1) {
    return gatewayUnavailable("gateway_intent_reference_ambiguous");
  }
  if (gatewayIntents.length === 1) {
    return processGatewayWebhook(gatewayIntents[0], reference, event);
  }

  const order = await getOrderByProviderReference(reference);
  if (!order) {
    return NextResponse.json({ received: true, ignored: true });
  }

  if (order.paymentStatus === "SUCCESS") {
    return NextResponse.json({ received: true, idempotent: true });
  }

  switch (event) {
    case "charge.success": {
      const payment = await getPaymentByOrderId(order.id);
      const snapshotAmount = Number(order.sellingPriceSnapshot ?? 0);
      if (!Number.isFinite(snapshotAmount) || snapshotAmount <= 0) {
        return NextResponse.json({ error: "Order snapshot is missing or invalid" }, { status: 400 });
      }

      const expectedAmount = Math.round(snapshotAmount * 100);
      const paymentDecision = classifyPaystackChargeSuccess(data, expectedAmount);

      if (paymentDecision.kind === "invalid" && paymentDecision.reason === "currency") {
        return NextResponse.json({ error: "Currency mismatch" }, { status: 400 });
      }
      if (paymentDecision.kind !== "success") {
        return NextResponse.json({ error: "Amount mismatch" }, { status: 400 });
      }

      // Atomic conditional write: only proceeds if paymentStatus is NOT already SUCCESS.
      // Returns false only when another request has already marked the order successful.
      const claimed = await fsConditionalClaimPayment(order.id, {
        paymentStatus: "SUCCESS",
        fulfillmentStatus: "PROCESSING",
      });
      if (!claimed) {
        return NextResponse.json({ received: true, idempotent: true });
      }

      if (payment) {
        await fsUpdate("payments", payment.id, {
          status: "SUCCESS",
          providerReference: reference,
          amount: order.sellingPriceSnapshot,
          currency: "GHS",
          paidAt: data?.paid_at ?? new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }

      order.paymentStatus = "SUCCESS";
      order.fulfillmentStatus = "PROCESSING";
      await processFulfillment(order);
      return NextResponse.json({ received: true, processed: true });
    }

    case "charge.failed": {
      const payment = await getPaymentByOrderId(order.id);
      if (payment?.status === "SUCCESS") {
        return NextResponse.json({ received: true, idempotent: true });
      }

      const orderUpdated = await fsConditionalUpdateUnlessSuccessful(
        "orders",
        order.id,
        "paymentStatus",
        { paymentStatus: "FAILED" },
      );
      if (!orderUpdated) {
        return NextResponse.json({ received: true, idempotent: true });
      }

      return NextResponse.json({ received: true, processed: true });
    }

    default:
      return NextResponse.json({ received: true, ignored: true });
  }
}
