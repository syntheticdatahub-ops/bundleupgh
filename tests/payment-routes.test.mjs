import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mock, test } from "node:test";
import {
  normalizePaystackAmount,
  verifyPaystackSignature as verifyActualPaystackSignature,
} from "../src/lib/paystack.ts";

const state = {
  order: null,
  payment: null,
  verification: null,
  events: [],
  signatureBody: null,
  claimResult: true,
  claimError: null,
  conditionalUpdateError: null,
  gatewayIntents: [],
  gatewayLookupReferences: [],
  gatewayVerification: null,
  gatewayVerificationError: null,
  gatewayVerificationCalls: [],
  gatewayUpdateError: null,
  gatewayUpdateErrorAfterWrite: null,
  gatewayUpdateCorruptAfterWrite: null,
  gatewayUpdateResult: true,
  orderLookupCalls: 0,
};

function resetState(overrides = {}) {
  Object.assign(state, {
    order: {
      id: "order-doc-1",
      publicReference: "BU-ABC123",
      paymentStatus: "PENDING",
      fulfillmentStatus: "PENDING",
      sellingPriceSnapshot: 12.5,
      bundleNameSnapshot: "Test bundle",
      recipientPhone: "0200000000",
      networkId: "network-1",
    },
    payment: {
      id: "payment-doc-1",
      status: "PENDING",
    },
    verification: { status: "success", amount: 1250, currency: "GHS", paid_at: "2026-10-25T00:00:00Z" },
    events: [],
    signatureBody: null,
    claimResult: true,
    claimError: null,
    conditionalUpdateError: null,
    gatewayIntents: [],
    gatewayLookupReferences: [],
    gatewayVerification: null,
    gatewayVerificationError: null,
    gatewayVerificationCalls: [],
    gatewayUpdateError: null,
    gatewayUpdateErrorAfterWrite: null,
    gatewayUpdateCorruptAfterWrite: null,
    gatewayUpdateResult: true,
    orderLookupCalls: 0,
  }, overrides);
}

mock.module(new URL("../node_modules/next/server.js", import.meta.url).href, {
  exports: {
    NextRequest: globalThis.Request,
    NextResponse: {
      json(body, init = {}) {
        return new Response(JSON.stringify(body), {
          status: init.status ?? 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  },
});

mock.module(new URL("../src/lib/firestore-rest.ts", import.meta.url).href, {
  exports: {
    async fsUpdate(collection, id, data) {
      state.events.push({ type: "update", collection, id, data });
    },
    async fsConditionalClaimPayment(orderId, data) {
      state.events.push({ type: "claim", orderId, data });
      if (state.claimError) throw state.claimError;
      return state.claimResult;
    },
    async fsConditionalUpdateUnlessSuccessful(collection, id, statusField, data) {
      state.events.push({ type: "conditional-update", collection, id, statusField, data });
      if (state.conditionalUpdateError) throw state.conditionalUpdateError;
      return true;
    },
    async fsGatewayFindIntentsByReference(reference) {
      state.gatewayLookupReferences.push(reference);
      return state.gatewayIntents
        .filter((intent) => intent.paystackReference === reference)
        .map((intent) => structuredClone(intent));
    },
    async fsGatewayGetDocument(collection, id) {
      const intent = state.gatewayIntents.find((entry) => entry.id === id);
      return intent ? structuredClone(intent) : null;
    },
    async fsGatewayUpdateDocumentIfStatus(collection, id, expectedStatus, updateData) {
      state.events.push({ type: "gateway-conditional-update", collection, id, expectedStatus });
      if (state.gatewayUpdateError) throw state.gatewayUpdateError;
      const intent = state.gatewayIntents.find((entry) => entry.id === id);
      if (!intent || intent.status !== expectedStatus || !state.gatewayUpdateResult) return false;
      Object.assign(intent, structuredClone(updateData));
      if (state.gatewayUpdateCorruptAfterWrite) {
        Object.assign(intent, state.gatewayUpdateCorruptAfterWrite);
      }
      if (state.gatewayUpdateErrorAfterWrite) throw state.gatewayUpdateErrorAfterWrite;
      return true;
    },
  },
});

mock.module(new URL("../src/lib/orders.ts", import.meta.url).href, {
  exports: {
    extractPublicReferenceFromPaystackReference() {
      return null;
    },
    async getOrderByProviderReference() {
      state.orderLookupCalls += 1;
      return state.order;
    },
    async getOrderByPublicReference() {
      return state.order;
    },
    async getPaymentByOrderId() {
      return state.payment;
    },
  },
});

mock.module(new URL("../src/lib/fulfillment.ts", import.meta.url).href, {
  exports: {
    async processFulfillment(order) {
      state.events.push({ type: "fulfillment", order });
    },
  },
});

mock.module(new URL("../src/lib/paystack.ts", import.meta.url).href, {
  exports: {
    getPaystackSecretKey() {
      return "test-secret";
    },
    verifyPaystackSignature(rawBody, signature, secret) {
      state.signatureBody = rawBody;
      return verifyActualPaystackSignature(rawBody, signature, secret);
    },
    normalizePaystackAmount,
    async verifyPaystackTransaction(reference) {
      if (reference.startsWith("VANTA-")) {
        state.gatewayVerificationCalls.push(reference);
        if (state.gatewayVerificationError) throw state.gatewayVerificationError;
        return state.gatewayVerification;
      }
      return state.verification;
    },
  },
});

const verificationRoute = await import("../src/app/api/payments/verify/route.ts");
const webhookRoute = await import("../src/app/api/payments/webhook/route.ts");

function successfulWebhookRequest(rawBody) {
  const signature = crypto.createHmac("sha512", "test-secret").update(rawBody, "utf8").digest("hex");
  return new Request("https://bundleup.test/api/payments/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": signature },
    body: rawBody,
  });
}

function gatewayWebhookRequest(event, data = {}) {
  return successfulWebhookRequest(JSON.stringify({
    event,
    data: { reference: "VANTA-" + "a".repeat(64), ...data },
  }));
}

function gatewayIntent(overrides = {}) {
  const id = "a".repeat(64);
  return {
    id,
    tenantId: "vanta",
    tenantOrderId: "VNT-ORDER-1",
    amountMinor: 1250,
    currency: "GHS",
    paystackReference: `VANTA-${id}`,
    status: "INITIALIZED",
    ...overrides,
  };
}

function successfulGatewayVerification(intent, overrides = {}) {
  return {
    status: "success",
    reference: intent.paystackReference,
    amount: intent.amountMinor,
    currency: intent.currency,
    id: 8812,
    ...overrides,
  };
}

function sideEffectTypes() {
  return state.events.map((event) => event.type);
}

const malformedAmounts = [
  ["array", [1250]],
  ["fractional", 1250.4],
  ["string", "1250"],
  ["missing", undefined],
  ["null", null],
  ["object", {}],
  ["NaN", Number.NaN],
  ["infinity", Number.POSITIVE_INFINITY],
  ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
];

test("verification rejects malformed provider amounts before any payment side effects", async (t) => {
  for (const [label, amount] of malformedAmounts) {
    await t.test(label, async () => {
      resetState({ verification: { status: "success", amount, currency: "GHS" } });
      const response = await verificationRoute.GET(
        new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
      );

      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, "Payment amount mismatch");
      assert.deepEqual(sideEffectTypes(), []);
    });
  }
});

test("charge.success rejects malformed provider amounts before any payment side effects", async (t) => {
  for (const [label, amount] of malformedAmounts) {
    await t.test(label, async () => {
      resetState();
      const rawBody = JSON.stringify({
        event: "charge.success",
        data: { reference: "PAY-BU-ABC123", amount, currency: "GHS" },
      });
      const response = await webhookRoute.POST(successfulWebhookRequest(rawBody));

      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, "Amount mismatch");
      assert.deepEqual(sideEffectTypes(), []);
    });
  }
});

test("verification rejects an ordinary amount mismatch before any payment side effects", async () => {
  resetState({ verification: { status: "success", amount: 1249, currency: "GHS" } });
  const response = await verificationRoute.GET(
    new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
  );

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Payment amount mismatch");
  assert.deepEqual(sideEffectTypes(), []);
});

test("charge.success rejects ordinary amount mismatches and invalid currencies before side effects", async (t) => {
  const invalidPayments = [
    ["amount mismatch", 1249, "GHS", "Amount mismatch"],
    ["wrong currency", 1250, "USD", "Currency mismatch"],
    ["missing currency", 1250, undefined, "Currency mismatch"],
  ];

  for (const [label, amount, currency, expectedError] of invalidPayments) {
    await t.test(label, async () => {
      resetState();
      const rawBody = JSON.stringify({
        event: "charge.success",
        data: { reference: "PAY-BU-ABC123", amount, currency },
      });
      const response = await webhookRoute.POST(successfulWebhookRequest(rawBody));

      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, expectedError);
      assert.deepEqual(sideEffectTypes(), []);
    });
  }
});

test("verification preserves valid success response and fulfillment behavior", async () => {
  resetState();
  const response = await verificationRoute.GET(
    new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.status, "success");
  assert.equal(body.orderId, "BU-ABC123");
  assert.equal(body.reference, "PAY-BU-ABC123");
  assert.equal(body.fulfillmentStatus, "PROCESSING");
  assert.deepEqual(sideEffectTypes(), ["claim", "update", "fulfillment"]);
});

test("charge.success preserves acknowledgement and fulfillment behavior", async () => {
  resetState();
  const rawBody = '{\n  "event": "charge.success",\n  "data": { "reference": "PAY-BU-ABC123", "amount": 1250, "currency": "GHS" }\n}';
  const response = await webhookRoute.POST(successfulWebhookRequest(rawBody));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true, processed: true });
  assert.equal(state.signatureBody, rawBody);
  assert.deepEqual(sideEffectTypes(), ["claim", "update", "fulfillment"]);
});

test("webhook signature is checked against the exact raw request body", async () => {
  resetState();
  const rawBody = '{"event":"unknown","data":{"reference":"PAY-BU-ABC123"}}';
  const request = successfulWebhookRequest(rawBody);
  const alteredBodyRequest = new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: `${rawBody} `,
  });

  const response = await webhookRoute.POST(alteredBodyRequest);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "Invalid signature");
  assert.equal(state.signatureBody, `${rawBody} `);
  assert.deepEqual(sideEffectTypes(), []);
});

test("recognized pending verification states retain HTTP 202 processing behavior", async (t) => {
  for (const status of ["ongoing", "pay_offline", "processing", "pending"]) {
    await t.test(status, async () => {
      resetState({ verification: { status, amount: 1250, currency: "GHS" } });
      const response = await verificationRoute.GET(
        new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
      );

      const body = await response.json();
      assert.equal(response.status, 202);
      assert.equal(body.success, false);
      assert.equal(body.status, "processing");
      assert.equal(body.orderId, "BU-ABC123");
      assert.deepEqual(sideEffectTypes(), []);
    });
  }
});

test("wrong currency never reaches verification success or fulfillment", async () => {
  resetState({ verification: { status: "success", amount: 1250, currency: "USD" } });
  const response = await verificationRoute.GET(
    new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
  );

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Currency mismatch");
  assert.deepEqual(sideEffectTypes(), []);
});

test("unknown verification status retains processing response and cannot fulfill", async () => {
  resetState({ verification: { status: "authorized", amount: 1250, currency: "GHS" } });
  const response = await verificationRoute.GET(
    new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
  );

  assert.equal(response.status, 202);
  assert.equal((await response.json()).status, "processing");
  assert.deepEqual(sideEffectTypes(), []);
});

test("success-claim infrastructure errors return 500 rather than already-paid success", async () => {
  for (const error of [new Error("Firestore read failed"), new Error("Conditional payment claim conflicted")]) {
    resetState({ claimError: error });
    const response = await verificationRoute.GET(
      new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
    );

    assert.equal(response.status, 500);
    assert.equal((await response.json()).error, error.message);
    assert.deepEqual(sideEffectTypes(), ["claim"]);
  }
});

test("webhook success-claim read and concurrency errors do not acknowledge a duplicate success", async () => {
  for (const error of [new Error("Firestore read failed"), new Error("Conditional payment claim conflicted")]) {
    resetState({ claimError: error });
    const rawBody = JSON.stringify({
      event: "charge.success",
      data: { reference: "PAY-BU-ABC123", amount: 1250, currency: "GHS" },
    });

    await assert.rejects(
      webhookRoute.POST(successfulWebhookRequest(rawBody)),
      { message: error.message },
    );
    assert.deepEqual(sideEffectTypes(), ["claim"]);
  }
});

test("conditional failure-update read and conflict errors are not reported as already paid", async () => {
  for (const error of [new Error("Firestore read failed"), new Error("Conditional status update conflicted")]) {
    resetState({
      verification: { status: "failed", amount: 1250, currency: "GHS" },
      conditionalUpdateError: error,
    });
    const response = await verificationRoute.GET(
      new Request("https://bundleup.test/api/payments/verify?reference=PAY-BU-ABC123"),
    );

    assert.equal(response.status, 500);
    assert.equal((await response.json()).error, error.message);
    assert.deepEqual(sideEffectTypes(), ["conditional-update"]);
  }
});

test("webhook failure-update read and conflict errors do not acknowledge a duplicate success", async () => {
  for (const error of [new Error("Firestore read failed"), new Error("Conditional status update conflicted")]) {
    resetState({ conditionalUpdateError: error });
    const rawBody = JSON.stringify({
      event: "charge.failed",
      data: { reference: "PAY-BU-ABC123", amount: 1250, currency: "GHS" },
    });

    await assert.rejects(
      webhookRoute.POST(successfulWebhookRequest(rawBody)),
      { message: error.message },
    );
    assert.deepEqual(sideEffectTypes(), ["conditional-update"]);
  }
});

test("gateway webhook verifies provider terms before recording evidence without BundleUp fulfillment", async () => {
  const intent = gatewayIntent();
  resetState({
    gatewayIntents: [intent],
    gatewayVerification: successfulGatewayVerification(intent),
  });

  const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success", {
    amount: 1250,
    currency: "GHS",
  }));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body, {
    received: true,
    status: "payment_verified",
    evidence_only: true,
    idempotent: false,
  });
  assert.deepEqual(state.gatewayLookupReferences, [intent.paystackReference]);
  assert.deepEqual(state.gatewayVerificationCalls, [intent.paystackReference]);
  assert.equal(intent.status, "PAYMENT_VERIFIED");
  assert.equal(intent.providerReference, intent.paystackReference);
  assert.equal(intent.providerAmountMinor, 1250);
  assert.equal(intent.providerCurrency, "GHS");
  assert.equal("authorization_url" in body, false);
  assert.equal("intent_id" in body, false);
  assert.equal(state.orderLookupCalls, 0);
  assert.deepEqual(sideEffectTypes(), ["gateway-conditional-update"]);
});

test("an unmatched gateway reference follows the original BundleUp order lookup", async () => {
  resetState({ order: null });
  const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success", {
    reference: "VANTA-not-a-durable-intent",
    amount: 1250,
    currency: "GHS",
  }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true, ignored: true });
  assert.deepEqual(state.gatewayLookupReferences, ["VANTA-not-a-durable-intent"]);
  assert.equal(state.orderLookupCalls, 1);
  assert.deepEqual(sideEffectTypes(), []);
});

test("a matching gateway reference with inconsistent identity fails closed", async () => {
  const intent = gatewayIntent({ tenantId: "bundleup" });
  resetState({ gatewayIntents: [intent] });

  const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));

  assert.equal(response.status, 409);
  assert.equal(state.orderLookupCalls, 0);
  assert.deepEqual(state.gatewayVerificationCalls, []);
  assert.equal(intent.status, "INITIALIZED");
  assert.deepEqual(sideEffectTypes(), []);
});

test("gateway intents with invalid stored payment terms fail closed", async (t) => {
  for (const [label, overrides] of [
    ["unsafe amount", { amountMinor: Number.MAX_SAFE_INTEGER + 1 }],
    ["wrong currency", { currency: "USD" }],
    ["reference does not match deterministic identity", { id: "b".repeat(64) }],
  ]) {
    await t.test(label, async () => {
      const intent = gatewayIntent(overrides);
      resetState({ gatewayIntents: [intent] });

      const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));

      assert.equal(response.status, 409);
      assert.equal(state.orderLookupCalls, 0);
      assert.deepEqual(state.gatewayVerificationCalls, []);
      assert.deepEqual(sideEffectTypes(), []);
    });
  }
});

test("invalid signature does not perform gateway lookup or order processing", async () => {
  const intent = gatewayIntent();
  resetState({ gatewayIntents: [intent] });
  const request = gatewayWebhookRequest("charge.success");
  const invalidRequest = new Request(request.url, {
    method: "POST",
    headers: { "x-paystack-signature": "0".repeat(128) },
    body: await request.text(),
  });

  const response = await webhookRoute.POST(invalidRequest);

  assert.equal(response.status, 401);
  assert.deepEqual(state.gatewayLookupReferences, []);
  assert.equal(state.orderLookupCalls, 0);
  assert.deepEqual(sideEffectTypes(), []);
});

test("unmatched webhook references preserve BundleUp charge.success processing", async () => {
  resetState();
  const request = successfulWebhookRequest(JSON.stringify({
    event: "charge.success",
    data: { reference: "PAY-BU-ABC123", amount: 1250, currency: "GHS" },
  }));

  const response = await webhookRoute.POST(request);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true, processed: true });
  assert.equal(state.orderLookupCalls, 1);
  assert.deepEqual(sideEffectTypes(), ["claim", "update", "fulfillment"]);
});

test("gateway success with pending or mismatched provider verification stays unresolved", async (t) => {
  const cases = [
    ["pending status", (intent) => successfulGatewayVerification(intent, { status: "pending" })],
    ["reference mismatch", (intent) => successfulGatewayVerification(intent, { reference: "other-reference" })],
    ["amount mismatch", (intent) => successfulGatewayVerification(intent, { amount: 1249 })],
    ["currency mismatch", (intent) => successfulGatewayVerification(intent, { currency: "USD" })],
    ["malformed amount", (intent) => successfulGatewayVerification(intent, { amount: "1250" })],
  ];

  for (const [label, verificationFor] of cases) {
    await t.test(label, async () => {
      const intent = gatewayIntent();
      resetState({
        gatewayIntents: [intent],
        gatewayVerification: verificationFor(intent),
      });
      const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));
      const body = await response.json();

      assert.equal(response.status, 503);
      assert.equal(body.status, "unresolved");
      assert.equal(intent.status, "INITIALIZED");
      assert.equal("providerVerificationStatus" in intent, false);
      assert.equal(state.orderLookupCalls, 0);
      assert.deepEqual(sideEffectTypes(), []);
    });
  }
});

test("gateway verification errors and conditional conflicts are not acknowledged as processed", async (t) => {
  await t.test("provider error", async () => {
    const intent = gatewayIntent();
    resetState({
      gatewayIntents: [intent],
      gatewayVerificationError: new Error("mock provider error"),
    });
    const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));

    assert.equal(response.status, 503);
    assert.equal((await response.json()).status, "unresolved");
    assert.equal(intent.status, "INITIALIZED");
    assert.deepEqual(sideEffectTypes(), []);
  });

  await t.test("conditional update conflict without durable evidence", async () => {
    const intent = gatewayIntent();
    resetState({
      gatewayIntents: [intent],
      gatewayVerification: successfulGatewayVerification(intent),
      gatewayUpdateResult: false,
    });
    const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));

    assert.equal(response.status, 503);
    assert.equal(intent.status, "INITIALIZED");
    assert.deepEqual(sideEffectTypes(), ["gateway-conditional-update"]);
  });

  await t.test("write acknowledgement lost after evidence persisted", async () => {
    const intent = gatewayIntent();
    resetState({
      gatewayIntents: [intent],
      gatewayVerification: successfulGatewayVerification(intent),
      gatewayUpdateErrorAfterWrite: new Error("mock lost acknowledgement"),
    });
    const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));

    assert.equal(response.status, 200);
    assert.equal((await response.json()).idempotent, true);
    assert.equal(intent.status, "PAYMENT_VERIFIED");
    assert.deepEqual(sideEffectTypes(), ["gateway-conditional-update"]);
  });

  await t.test("successful write acknowledgement with inconsistent latest terms", async () => {
    const intent = gatewayIntent();
    resetState({
      gatewayIntents: [intent],
      gatewayVerification: successfulGatewayVerification(intent),
      gatewayUpdateCorruptAfterWrite: { amountMinor: 2000 },
    });
    const response = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));

    assert.equal(response.status, 503);
    assert.equal((await response.json()).status, "unresolved");
    assert.equal(intent.status, "PAYMENT_VERIFIED");
    assert.equal(state.orderLookupCalls, 0);
  });
});

test("duplicate and out-of-order gateway events do not overwrite verified evidence", async () => {
  const intent = gatewayIntent();
  resetState({
    gatewayIntents: [intent],
    gatewayVerification: successfulGatewayVerification(intent),
  });

  const first = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));
  const verifiedAt = intent.providerVerifiedAt;
  const duplicateSuccess = await webhookRoute.POST(gatewayWebhookRequest("charge.success"));
  const delayedFailure = await webhookRoute.POST(gatewayWebhookRequest("charge.failed"));

  assert.equal(first.status, 200);
  assert.equal(duplicateSuccess.status, 200);
  assert.equal((await duplicateSuccess.json()).idempotent, true);
  assert.equal(delayedFailure.status, 200);
  assert.equal((await delayedFailure.json()).idempotent, true);
  assert.equal(intent.status, "PAYMENT_VERIFIED");
  assert.equal(intent.providerVerifiedAt, verifiedAt);
  assert.equal(state.gatewayVerificationCalls.length, 1);
  assert.equal(state.events.filter((event) => event.type === "gateway-conditional-update").length, 1);
});

test("gateway charge.failed remains unresolved and never marks an intent failed", async () => {
  const intent = gatewayIntent();
  resetState({ gatewayIntents: [intent] });

  const response = await webhookRoute.POST(gatewayWebhookRequest("charge.failed"));

  assert.equal(response.status, 503);
  assert.equal((await response.json()).status, "unresolved");
  assert.equal(intent.status, "INITIALIZED");
  assert.deepEqual(state.gatewayVerificationCalls, []);
  assert.equal(state.orderLookupCalls, 0);
  assert.deepEqual(sideEffectTypes(), []);
});
