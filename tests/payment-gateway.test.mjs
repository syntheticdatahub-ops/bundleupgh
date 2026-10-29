import assert from "node:assert/strict";
import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { mock, test } from "node:test";
import {
  buildGatewayCanonicalMessage,
  signGatewayRequest,
} from "../src/lib/gateway-auth.ts";
import {
  getGatewayEvidenceSigningConfig,
  signGatewayEvidencePayload,
} from "../src/lib/gateway-evidence-signature.ts";

const secret = "test-only-vanta-gateway-secret-with-32-bytes";
const evidenceKeyPair = generateKeyPairSync("ed25519");
const evidencePrivateKey = evidenceKeyPair.privateKey.export({ format: "der", type: "pkcs8" });
const evidencePublicKey = evidenceKeyPair.publicKey;
process.env.VANTA_GATEWAY_EVIDENCE_KEY_ID = "test-evidence-2026-01";
process.env.VANTA_GATEWAY_EVIDENCE_SIGNING_KEY_BASE64 = evidencePrivateKey.toString("base64");
const allowlistedReturnUrl = "https://vanta.example/payments/callback";
const state = {
  config: { secret, returnUrls: new Set([allowlistedReturnUrl]) },
  nonces: new Map(),
  intents: new Map(),
  events: [],
  initializeCalls: [],
  verificationCalls: [],
  initializationResult: {
    id: 7744,
    reference: "$request",
    authorization_url: "https://checkout.paystack.com/test-access-code",
    access_code: "test-access-code",
  },
  initializationError: null,
  verificationResult: null,
  verificationError: null,
  initializeHook: null,
  intentUpdateHook: null,
  failNonceCreate: false,
  failIntentCreate: false,
  failIntentUpdateCount: 0,
  failIntentUpdateAfterPersistCount: 0,
  checkoutOrder: null,
};

const defaultRequestBody = {
  order_id: "VNT-ABC123",
  amount_minor: 1250,
  currency: "GHS",
  customer_email: "Customer@Example.com",
  return_url: allowlistedReturnUrl,
};
const idempotencyKey = "3c6a3be3-0d77-4fa2-95c7-493810d58343";

function resetState(overrides = {}) {
  state.config = { secret, returnUrls: new Set([allowlistedReturnUrl]) };
  state.nonces = new Map();
  state.intents = new Map();
  state.events = [];
  state.initializeCalls = [];
  state.verificationCalls = [];
  state.initializationResult = {
    id: 7744,
    reference: "$request",
    authorization_url: "https://checkout.paystack.com/test-access-code",
    access_code: "test-access-code",
  };
  state.initializationError = null;
  state.verificationResult = null;
  state.verificationError = null;
  state.initializeHook = null;
  state.intentUpdateHook = null;
  state.failNonceCreate = false;
  state.failIntentCreate = false;
  state.failIntentUpdateCount = 0;
  state.failIntentUpdateAfterPersistCount = 0;
  state.checkoutOrder = null;
  Object.assign(state, overrides);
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

mock.module(new URL("../src/lib/gateway-config.ts", import.meta.url).href, {
  exports: {
    getGatewayTenantConfig() {
      return state.config;
    },
  },
});

mock.module(new URL("../src/lib/firestore-rest.ts", import.meta.url).href, {
  exports: {
    async fsGatewayCreateDocument(collection, id, data) {
      state.events.push({ type: "create", collection, id });
      if (collection === "gateway_request_nonces") {
        if (state.failNonceCreate) throw new Error("mock nonce persistence failure");
        if (state.nonces.has(id)) return false;
        state.nonces.set(id, structuredClone(data));
        return true;
      }
      if (state.failIntentCreate) throw new Error("mock intent persistence failure");
      if (state.intents.has(id)) return false;
      state.intents.set(id, { ...structuredClone(data), updateTime: "time-1" });
      return true;
    },
    async fsGatewayGetDocument(collection, id) {
      state.events.push({ type: "get", collection, id });
      if (collection === "gateway_payment_intents") {
        const intent = state.intents.get(id);
        return intent ? structuredClone(intent) : null;
      }
      return null;
    },
    async fsGatewayUpdateDocumentIfStatus(collection, id, expectedStatus, updateData) {
      state.events.push({ type: "conditional-update", collection, id, expectedStatus });
      await state.intentUpdateHook?.(id, expectedStatus, updateData);
      if (state.failIntentUpdateCount > 0) {
        state.failIntentUpdateCount -= 1;
        throw new Error("mock intent update failure");
      }
      const intent = state.intents.get(id);
      if (!intent || intent.status !== expectedStatus) return false;
      Object.assign(intent, structuredClone(updateData), { updateTime: `time-${state.events.length}` });
      if (state.failIntentUpdateAfterPersistCount > 0) {
        state.failIntentUpdateAfterPersistCount -= 1;
        throw new Error("mock acknowledgement lost after persistence");
      }
      return true;
    },
    async fsUpdate(collection, id, data) {
      state.events.push({ type: "legacy-update", collection, id, data });
    },
  },
});

mock.module(new URL("../src/lib/orders.ts", import.meta.url).href, {
  exports: {
    async getOrderByPublicReference() {
      return state.checkoutOrder;
    },
    async getOrderById() {
      return null;
    },
    async getPaymentByOrderId() {
      return null;
    },
    async createPayment(data) {
      state.events.push({ type: "legacy-create-payment", data });
      return { id: "bundleup-payment-1", ...data };
    },
  },
});

mock.module(new URL("../src/lib/paystack.ts", import.meta.url).href, {
  exports: {
    async initializePaystackTransaction(input) {
      state.initializeCalls.push(input);
      await state.initializeHook?.(input);
      if (state.initializationError) throw state.initializationError;
      if (typeof state.initializationResult === "function") {
        return state.initializationResult(input);
      }
      if (state.initializationResult?.reference === "$request") {
        return { ...state.initializationResult, reference: input.reference };
      }
      return state.initializationResult;
    },
    async verifyPaystackTransaction(reference) {
      state.verificationCalls.push(reference);
      if (state.verificationError) throw state.verificationError;
      if (typeof state.verificationResult === "function") {
        return state.verificationResult(reference);
      }
      if (state.verificationResult) return state.verificationResult;
      const intent = [...state.intents.values()].find((entry) => entry.paystackReference === reference);
      return {
        status: "success",
        reference,
        amount: intent?.amountMinor,
        currency: intent?.currency,
        id: 991,
        paid_at: "2026-10-26T00:00:00.000Z",
      };
    },
    generatePaystackReference(orderReference) {
      return `PAY-${orderReference}-TEST`;
    },
    getPaystackCallbackUrl() {
      return "https://bundleup.example/buy/callback";
    },
    toPaystackAmount(amount) {
      return Math.round(amount * 100);
    },
  },
});

const gatewayRoute = await import("../src/app/api/gateway/v1/payment-intents/route.ts");
const gatewayReconcileRoute = await import("../src/app/api/gateway/v1/payment-intents/reconcile/route.ts");
const bundleUpInitializeRoute = await import("../src/app/api/payments/initialize/route.ts");

function signedRequest({
  body = defaultRequestBody,
  key = idempotencyKey,
  nonce = "test-nonce-00000001",
  timestamp = Math.floor(Date.now() / 1000).toString(),
  signatureSecret = secret,
  signatureOverride,
  path = "/api/gateway/v1/payment-intents",
} = {}) {
  const rawBody = JSON.stringify(body);
  const canonicalMessage = buildGatewayCanonicalMessage({
    method: "POST",
    path,
    timestamp,
    nonce,
    idempotencyKey: key,
    body: rawBody,
  });
  const signature = signatureOverride ?? signGatewayRequest(canonicalMessage, signatureSecret);
  return new Request(`https://bundleup.example${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
      "x-vanta-timestamp": timestamp,
      "x-vanta-nonce": nonce,
      "x-vanta-signature": signature,
    },
    body: rawBody,
  });
}

function signedReconciliationRequest(intentId, options = {}) {
  const intent = state.intents.get(intentId);
  const body = {
    tenant_id: "vanta",
    payment_id: idempotencyKey,
    order_reference: intent?.tenantOrderId ?? defaultRequestBody.order_id,
    amount_minor: intent?.amountMinor ?? defaultRequestBody.amount_minor,
    currency: intent?.currency ?? defaultRequestBody.currency,
    intent_id: intentId,
    ...options.bodyOverrides,
  };
  return signedRequest({
    ...options,
    body,
    key: options.key ?? idempotencyKey,
    path: "/api/gateway/v1/payment-intents/reconcile",
  });
}

async function responsePayload(response, expectedNonce) {
  const envelope = await response.json();
  if (typeof envelope?.payload !== "string" || typeof envelope?.signature !== "string") {
    return envelope;
  }
  const payloadBytes = Buffer.from(envelope.payload, "base64url");
  assert.equal(payloadBytes.toString("base64url"), envelope.payload);
  assert.equal(
    verifySignature(null, payloadBytes, evidencePublicKey, Buffer.from(envelope.signature, "base64url")),
    true,
  );
  const payload = JSON.parse(payloadBytes.toString("utf8"));
  assert.equal(payload.version, 1);
  assert.equal(payload.key_id, "test-evidence-2026-01");
  if (expectedNonce) assert.equal(payload.request_nonce, expectedNonce);
  return payload;
}

function verifyEvidenceEnvelope(envelope, trustedKeys, {
  expectedNonce,
  now = Date.now(),
  usedNonces = new Set(),
} = {}) {
  if (
    !envelope ||
    typeof envelope.payload !== "string" ||
    typeof envelope.signature !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(envelope.payload) ||
    !/^[A-Za-z0-9_-]+$/.test(envelope.signature)
  ) {
    return null;
  }
  const payloadBytes = Buffer.from(envelope.payload, "base64url");
  const signatureBytes = Buffer.from(envelope.signature, "base64url");
  if (
    payloadBytes.toString("base64url") !== envelope.payload ||
    signatureBytes.toString("base64url") !== envelope.signature ||
    signatureBytes.length !== 64
  ) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return null;
  }
  const publicKey = trustedKeys.get(payload.key_id);
  const issuedAt = Date.parse(payload.issued_at);
  if (
    !publicKey ||
    payload.version !== 1 ||
    new Date(issuedAt).toISOString() !== payload.issued_at ||
    payload.request_nonce !== expectedNonce ||
    !Number.isFinite(issuedAt) ||
    Math.abs(now - issuedAt) > 300_000 ||
    usedNonces.has(payload.request_nonce) ||
    !verifySignature(null, payloadBytes, publicKey, signatureBytes)
  ) {
    return null;
  }
  usedNonces.add(payload.request_nonce);
  return payload;
}

function validEvidence(intent, overrides = {}) {
  return {
    status: "PAYMENT_VERIFIED",
    providerVerificationStatus: "success",
    providerReference: intent.paystackReference,
    providerAmountMinor: intent.amountMinor,
    providerCurrency: intent.currency,
    providerVerifiedAt: "2026-10-26T00:00:00.000Z",
    paystackTransactionId: "8812",
    ...overrides,
  };
}

test("initializes a valid authenticated VANTA payment intent", async () => {
  resetState();
  const response = await gatewayRoute.POST(signedRequest());
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.status, "initialized");
  assert.equal(body.idempotent, false);
  assert.match(body.reference, /^VANTA-[0-9a-f]{64}$/);
  assert.equal(body.authorization_url, state.initializationResult.authorization_url);
  assert.equal(state.initializeCalls.length, 1);
  assert.deepEqual(state.initializeCalls[0], {
    amountInPesewas: 1250,
    email: "customer@example.com",
    reference: body.reference,
    callbackUrl: `${allowlistedReturnUrl}?payment_id=${idempotencyKey}`,
  });
  const intent = state.intents.get(body.intent_id);
  assert.equal(intent.tenantId, "vanta");
  assert.equal(intent.tenantOrderId, "VNT-ABC123");
  assert.equal(intent.amountMinor, 1250);
  assert.equal(intent.currency, "GHS");
  assert.equal(intent.status, "INITIALIZED");
  assert.equal(intent.paystackTransactionId, "7744");
  assert.equal(intent.idempotencyKeyHash.length, 64);
  assert.equal(intent.requestFingerprint.length, 64);
  assert.equal(state.nonces.size, 1);
});

test("initialization rejects malformed provider responses without exposing checkout URLs", async (t) => {
  const cases = [
    ["missing reference", () => ({
      reference: undefined,
      authorization_url: "https://checkout.paystack.com/test-access-code",
      access_code: "test-access-code",
    })],
    ["mismatched reference", (request) => ({
      reference: `${request.reference}-other`,
      authorization_url: "https://checkout.paystack.com/test-access-code",
      access_code: "test-access-code",
    })],
    ["invalid checkout URL", (request) => ({
      reference: request.reference,
      authorization_url: "https://attacker.example/test",
      access_code: "test-access-code",
    })],
    ["malformed provider response", () => ({ authorization_url: "not a URL" })],
    ["missing access code", (request) => ({
      reference: request.reference,
      authorization_url: "https://checkout.paystack.com/test-access-code",
    })],
    ["blank access code", (request) => ({
      reference: request.reference,
      authorization_url: "https://checkout.paystack.com/test-access-code",
      access_code: " ",
    })],
  ];

  for (const [label, result] of cases) {
    await t.test(label, async () => {
      resetState({ initializationResult: result });
      const response = await gatewayRoute.POST(signedRequest());
      const body = await response.json();
      const intent = state.intents.get(body.intent_id);

      assert.equal(response.status, 502);
      assert.equal(body.status, "initialization_unknown");
      assert.equal("authorization_url" in body, false);
      assert.equal(intent.status, "INITIALIZATION_UNKNOWN");
      assert.equal("authorizationUrl" in intent, false);
    });
  }
});

test("a delayed initialization response cannot overwrite a newer durable state", async () => {
  resetState({
    initializeHook: async ({ reference }) => {
      const intent = [...state.intents.values()][0];
      intent.status = "PAYMENT_VERIFIED";
      intent.paystackReference = reference;
    },
  });
  const response = await gatewayRoute.POST(signedRequest());
  const body = await response.json();
  const intent = state.intents.get(body.intent_id);

  assert.equal(response.status, 502);
  assert.equal(body.status, "initialization_unknown");
  assert.equal("authorization_url" in body, false);
  assert.equal(intent.status, "PAYMENT_VERIFIED");
  assert.equal("authorizationUrl" in intent, false);
});

test("rejects missing configuration and invalid credentials or signatures", async (t) => {
  await t.test("missing tenant secret", async () => {
    resetState({ config: { secret: "", returnUrls: new Set([allowlistedReturnUrl]) } });
    const response = await gatewayRoute.POST(signedRequest());
    assert.equal(response.status, 503);
    assert.equal(state.initializeCalls.length, 0);
  });

  await t.test("invalid signature", async () => {
    resetState();
    const response = await gatewayRoute.POST(signedRequest({ signatureOverride: "0".repeat(64) }));
    assert.equal(response.status, 401);
    assert.equal(state.nonces.size, 0);
    assert.equal(state.initializeCalls.length, 0);
  });

  await t.test("missing signature", async () => {
    resetState();
    const response = await gatewayRoute.POST(signedRequest({ signatureOverride: "" }));
    assert.equal(response.status, 401);
    assert.equal(state.initializeCalls.length, 0);
  });
});

test("rejects stale timestamps before replay or payment persistence", async () => {
  resetState();
  const staleTimestamp = (Math.floor(Date.now() / 1000) - 301).toString();
  const response = await gatewayRoute.POST(signedRequest({ timestamp: staleTimestamp }));

  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "Gateway request timestamp is stale.");
  assert.equal(state.nonces.size, 0);
  assert.equal(state.initializeCalls.length, 0);
});

test("rejects a replayed nonce without initializing a second transaction", async () => {
  resetState();
  const request = signedRequest();
  assert.equal((await gatewayRoute.POST(request)).status, 200);
  const replayResponse = await gatewayRoute.POST(signedRequest());

  assert.equal(replayResponse.status, 409);
  assert.equal((await replayResponse.json()).error, "Gateway request nonce has already been used.");
  assert.equal(state.initializeCalls.length, 1);
});

test("rejects invalid order, amount, currency, customer email, return URL and tenant fields", async (t) => {
  const cases = [
    ["empty order id", { ...defaultRequestBody, order_id: "" }],
    ["missing order id", { ...defaultRequestBody, order_id: undefined }],
    ["invalid order id", { ...defaultRequestBody, order_id: "not an order" }],
    ["zero amount", { ...defaultRequestBody, amount_minor: 0 }],
    ["missing amount", { ...defaultRequestBody, amount_minor: undefined }],
    ["fractional amount", { ...defaultRequestBody, amount_minor: 1250.5 }],
    ["unsafe amount", { ...defaultRequestBody, amount_minor: Number.MAX_SAFE_INTEGER + 1 }],
    ["string amount", { ...defaultRequestBody, amount_minor: "1250" }],
    ["invalid currency", { ...defaultRequestBody, currency: "USD" }],
    ["missing currency", { ...defaultRequestBody, currency: undefined }],
    ["lowercase currency", { ...defaultRequestBody, currency: "ghs" }],
    ["invalid customer email", { ...defaultRequestBody, customer_email: "not-an-email" }],
    ["missing customer email", { ...defaultRequestBody, customer_email: undefined }],
    ["unapproved return URL", { ...defaultRequestBody, return_url: "https://attacker.example/return" }],
    ["missing return URL", { ...defaultRequestBody, return_url: undefined }],
    ["HTTP return URL", { ...defaultRequestBody, return_url: "http://vanta.example/payments/callback" }],
    ["pre-existing payment_id return URL", { ...defaultRequestBody, return_url: `${allowlistedReturnUrl}?payment_id=other` }],
    ["caller-supplied tenant", { ...defaultRequestBody, tenant_id: "bundleup" }],
  ];

  for (const [label, body] of cases) {
    await t.test(label, async () => {
      resetState();
      const response = await gatewayRoute.POST(signedRequest({ body }));
      assert.equal(response.status, 400);
      assert.equal(state.initializeCalls.length, 0);
      assert.equal(state.intents.size, 0);
    });
  }
});

test("gateway callback appends the payment UUID and preserves allowlisted query parameters", async () => {
  const returnUrl = "https://vanta.example/payments/bundleup/return?source=checkout&lang=en";
  resetState({
    config: { secret, returnUrls: new Set([returnUrl]) },
  });
  const response = await gatewayRoute.POST(signedRequest({
    nonce: "callback-query-preserve-0001",
    body: { ...defaultRequestBody, return_url: returnUrl },
  }));
  const body = await response.json();

  assert.equal(response.status, 200);
  const callbackUrl = new URL(state.initializeCalls[0].callbackUrl);
  assert.equal(callbackUrl.origin + callbackUrl.pathname, "https://vanta.example/payments/bundleup/return");
  assert.equal(callbackUrl.searchParams.get("source"), "checkout");
  assert.equal(callbackUrl.searchParams.get("lang"), "en");
  assert.equal(callbackUrl.searchParams.getAll("payment_id").length, 1);
  assert.equal(callbackUrl.searchParams.get("payment_id"), idempotencyKey);
  assert.equal(body.status, "initialized");
});

test("gateway callback rejects a base URL with a pre-existing payment_id before dispatch", async () => {
  const returnUrl = `${allowlistedReturnUrl}?payment_id=other`;
  resetState({
    config: { secret, returnUrls: new Set([returnUrl]) },
  });
  const response = await gatewayRoute.POST(signedRequest({
    nonce: "callback-existing-payment-id",
    body: { ...defaultRequestBody, return_url: returnUrl },
  }));

  assert.equal(response.status, 400);
  assert.equal(state.initializeCalls.length, 0);
  assert.equal(state.intents.size, 0);
});

test("gateway callback rejects a non-allowlisted base URL before dispatch", async () => {
  resetState();
  const response = await gatewayRoute.POST(signedRequest({
    nonce: "callback-unallowlisted-base",
    body: { ...defaultRequestBody, return_url: "https://attacker.example/payments/bundleup/return" },
  }));

  assert.equal(response.status, 400);
  assert.equal(state.initializeCalls.length, 0);
  assert.equal(state.intents.size, 0);
});

test("same idempotency key and payload returns the existing intent", async () => {
  resetState();
  const first = await gatewayRoute.POST(signedRequest({ nonce: "test-nonce-00000002" }));
  const firstBody = await first.json();
  const second = await gatewayRoute.POST(signedRequest({
    nonce: "test-nonce-00000003",
    body: { ...defaultRequestBody, customer_email: "customer@example.com" },
  }));
  const secondBody = await second.json();

  assert.equal(second.status, 200);
  assert.equal(secondBody.idempotent, true);
  assert.equal(secondBody.intent_id, firstBody.intent_id);
  assert.equal(secondBody.reference, firstBody.reference);
  assert.equal(secondBody.authorization_url, firstBody.authorization_url);
  assert.equal(state.initializeCalls.length, 1);
});

test("same idempotency key with different normalized terms returns conflict", async () => {
  resetState();
  assert.equal((await gatewayRoute.POST(signedRequest({ nonce: "test-nonce-00000004" }))).status, 200);
  const response = await gatewayRoute.POST(signedRequest({
    nonce: "test-nonce-00000005",
    body: { ...defaultRequestBody, amount_minor: 1251 },
  }));

  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /different request/);
  assert.equal(state.initializeCalls.length, 1);
});

test("concurrent duplicate requests create one intent and call Paystack once", async () => {
  resetState();
  const [first, second] = await Promise.all([
    gatewayRoute.POST(signedRequest({ nonce: "test-nonce-00000006" })),
    gatewayRoute.POST(signedRequest({ nonce: "test-nonce-00000007" })),
  ]);

  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  assert.equal(state.intents.size, 1);
  assert.equal(state.initializeCalls.length, 1);
});

test("Paystack rejection and timeout remain locked in an unknown state", async (t) => {
  for (const [label, error] of [
    ["provider rejection", new Error("provider rejected initialization")],
    ["timeout", new Error("Paystack request timed out")],
  ]) {
    await t.test(label, async () => {
      resetState({ initializationError: error });
      const response = await gatewayRoute.POST(signedRequest());
      const body = await response.json();

      assert.equal(response.status, 502);
      assert.equal(body.status, "initialization_unknown");
      assert.equal(state.intents.get(body.intent_id).status, "INITIALIZATION_UNKNOWN");
      const retry = await gatewayRoute.POST(signedRequest({ nonce: `retry-nonce-${label.replaceAll(" ", "-")}` }));
      assert.equal(retry.status, 409);
      assert.equal(state.initializeCalls.length, 1);
    });
  }
});

test("nonce and intent persistence failures happen before Paystack initialization", async (t) => {
  await t.test("nonce persistence failure", async () => {
    resetState({ failNonceCreate: true });
    const response = await gatewayRoute.POST(signedRequest());
    assert.equal(response.status, 503);
    assert.equal(state.initializeCalls.length, 0);
    assert.equal(state.intents.size, 0);
  });

  await t.test("intent persistence failure", async () => {
    resetState({ failIntentCreate: true });
    const response = await gatewayRoute.POST(signedRequest());
    assert.equal(response.status, 500);
    assert.equal(state.initializeCalls.length, 0);
    assert.equal(state.intents.size, 0);
  });
});

test("persistence failure after Paystack initialization cannot trigger a second initialization", async () => {
  resetState({ failIntentUpdateCount: 1 });
  const response = await gatewayRoute.POST(signedRequest());
  const body = await response.json();

  assert.equal(response.status, 502);
  assert.equal(body.status, "initialization_unknown");
  assert.equal(state.intents.get(body.intent_id).status, "INITIALIZATION_UNKNOWN");
  assert.equal(state.initializeCalls.length, 1);
  const retry = await gatewayRoute.POST(signedRequest({ nonce: "test-nonce-00000008" }));
  assert.equal(retry.status, 409);
  assert.equal(state.initializeCalls.length, 1);
});

test("reconciliation records evidence only for a matching successful transaction", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  state.verificationResult = {
    status: "success",
    reference: initialized.reference,
    amount: 1250,
    currency: "GHS",
    id: 8812,
    paid_at: "2026-10-26T00:00:00.000Z",
  };

  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "reconcile-nonce-000001" },
  ));
  const body = await responsePayload(response);
  const intent = state.intents.get(initialized.intent_id);

  assert.equal(response.status, 200);
  assert.equal(body.outcome, "payment_verified");
  assert.equal(body.tenant_id, "vanta");
  assert.equal(body.payment_id, idempotencyKey);
  assert.equal(body.order_reference, defaultRequestBody.order_id);
  assert.equal(body.intent_id, initialized.intent_id);
  assert.equal(body.reference, initialized.reference);
  assert.equal(body.amount_minor, 1250);
  assert.equal(body.currency, "GHS");
  assert.equal(body.provider_status, "success");
  assert.equal(body.transaction_id, "8812");
  assert.equal(body.request_nonce, "reconcile-nonce-000001");
  assert.deepEqual(
    Object.keys(body),
    [
      "version",
      "key_id",
      "tenant_id",
      "payment_id",
      "order_reference",
      "intent_id",
      "request_nonce",
      "issued_at",
      "outcome",
      "provider",
      "reference",
      "amount_minor",
      "currency",
      "provider_status",
      "verified_at",
      "transaction_id",
    ],
  );
  assert.equal(intent.status, "PAYMENT_VERIFIED");
  assert.equal(intent.providerVerificationStatus, "success");
  assert.equal(intent.providerReference, initialized.reference);
  assert.equal(intent.providerAmountMinor, 1250);
  assert.equal(intent.providerCurrency, "GHS");
  assert.equal(intent.paystackTransactionId, "8812");
  assert.deepEqual(state.verificationCalls, [initialized.reference]);
  assert.equal(state.initializeCalls.length, 1);
  assert.equal(state.events.some((event) => event.type === "legacy-update" && event.collection === "orders"), false);
});

test("signed evidence binds exact bytes, nonce, freshness, and key ID", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "signed-envelope-nonce-0001" },
  ));
  const envelope = await response.json();
  const trustedKeys = new Map([["test-evidence-2026-01", evidencePublicKey]]);
  const usedNonces = new Set();
  const verified = verifyEvidenceEnvelope(envelope, trustedKeys, {
    expectedNonce: "signed-envelope-nonce-0001",
    usedNonces,
  });
  assert.equal(verified.outcome, "payment_verified");

  const alteredPayloadBytes = Buffer.from(envelope.payload, "base64url");
  alteredPayloadBytes[0] ^= 1;
  const alteredBytes = { ...envelope, payload: alteredPayloadBytes.toString("base64url") };
  assert.equal(verifyEvidenceEnvelope(alteredBytes, trustedKeys, {
    expectedNonce: "signed-envelope-nonce-0001",
  }), null);
  const alteredSignatureBytes = Buffer.from(envelope.signature, "base64url");
  alteredSignatureBytes[0] ^= 1;
  assert.equal(verifyEvidenceEnvelope({
    ...envelope,
    signature: alteredSignatureBytes.toString("base64url"),
  }, trustedKeys, { expectedNonce: "signed-envelope-nonce-0001" }), null);
  assert.equal(verifyEvidenceEnvelope(envelope, trustedKeys, {
    expectedNonce: "different-request-nonce",
  }), null);
  assert.equal(verifyEvidenceEnvelope(envelope, trustedKeys, {
    expectedNonce: "signed-envelope-nonce-0001",
    usedNonces,
  }), null);

  const parsed = JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8"));
  const verificationNow = Date.now();
  const stalePayload = { ...parsed, request_nonce: "stale-evidence-nonce", issued_at: new Date(verificationNow - 300_001).toISOString() };
  const staleEnvelope = signGatewayEvidencePayload(stalePayload, getGatewayEvidenceSigningConfig());
  assert.equal(verifyEvidenceEnvelope(staleEnvelope, trustedKeys, {
    expectedNonce: "stale-evidence-nonce",
    now: verificationNow,
  }), null);
  const boundaryPayload = { ...stalePayload, request_nonce: "boundary-evidence-nonce", issued_at: new Date(verificationNow - 300_000).toISOString() };
  const boundaryEnvelope = signGatewayEvidencePayload(boundaryPayload, getGatewayEvidenceSigningConfig());
  assert.ok(verifyEvidenceEnvelope(boundaryEnvelope, trustedKeys, {
    expectedNonce: "boundary-evidence-nonce",
    now: verificationNow,
  }));
  const futureBoundaryPayload = {
    ...boundaryPayload,
    request_nonce: "future-boundary-evidence-nonce",
    issued_at: new Date(verificationNow + 300_000).toISOString(),
  };
  const futureBoundaryEnvelope = signGatewayEvidencePayload(futureBoundaryPayload, getGatewayEvidenceSigningConfig());
  assert.ok(verifyEvidenceEnvelope(futureBoundaryEnvelope, trustedKeys, {
    expectedNonce: "future-boundary-evidence-nonce",
    now: verificationNow,
  }));
  const futureStalePayload = {
    ...futureBoundaryPayload,
    request_nonce: "future-stale-evidence-nonce",
    issued_at: new Date(verificationNow + 300_001).toISOString(),
  };
  const futureStaleEnvelope = signGatewayEvidencePayload(futureStalePayload, getGatewayEvidenceSigningConfig());
  assert.equal(verifyEvidenceEnvelope(futureStaleEnvelope, trustedKeys, {
    expectedNonce: "future-stale-evidence-nonce",
    now: verificationNow,
  }), null);
});

test("evidence key rotation accepts overlapping trusted keys and rejects unknown IDs", () => {
  const oldPair = generateKeyPairSync("ed25519");
  const newPair = generateKeyPairSync("ed25519");
  const oldPayload = {
    version: 1,
    key_id: "evidence-old",
    tenant_id: "vanta",
    payment_id: idempotencyKey,
    order_reference: "VNT-ABC123",
    intent_id: null,
    request_nonce: "key-rotation-nonce-old",
    issued_at: new Date().toISOString(),
    outcome: "unresolved",
  };
  const newPayload = {
    ...oldPayload,
    key_id: "evidence-new",
    request_nonce: "key-rotation-nonce-new",
  };
  const asConfig = (keyId, pair) => ({
    keyId,
    privateKey: pair.privateKey,
  });
  const overlapTrust = new Map([
    ["evidence-old", oldPair.publicKey],
    ["evidence-new", newPair.publicKey],
  ]);
  const oldEnvelope = signGatewayEvidencePayload(oldPayload, asConfig("evidence-old", oldPair));
  const newEnvelope = signGatewayEvidencePayload(newPayload, asConfig("evidence-new", newPair));
  assert.ok(verifyEvidenceEnvelope(oldEnvelope, overlapTrust, { expectedNonce: oldPayload.request_nonce }));
  assert.ok(verifyEvidenceEnvelope(newEnvelope, overlapTrust, { expectedNonce: newPayload.request_nonce }));
  assert.equal(verifyEvidenceEnvelope(newEnvelope, new Map(), {
    expectedNonce: newPayload.request_nonce,
  }), null);
});

test("invalid evidence signing configuration fails closed before nonce or payment processing", async () => {
  resetState();
  const originalKeyId = process.env.VANTA_GATEWAY_EVIDENCE_KEY_ID;
  const originalKey = process.env.VANTA_GATEWAY_EVIDENCE_SIGNING_KEY_BASE64;
  process.env.VANTA_GATEWAY_EVIDENCE_KEY_ID = "invalid key id";
  try {
    const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
      "a".repeat(64),
      { nonce: "invalid-signing-config-nonce" },
    ));
    assert.equal(response.status, 503);
    assert.equal(state.nonces.size, 0);
    assert.equal(state.verificationCalls.length, 0);
  } finally {
    process.env.VANTA_GATEWAY_EVIDENCE_KEY_ID = originalKeyId;
    process.env.VANTA_GATEWAY_EVIDENCE_SIGNING_KEY_BASE64 = originalKey;
  }
});

test("evidence signing rejects malformed and non-Ed25519 private keys", () => {
  const rsaPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPrivateKey = rsaPair.privateKey.export({ format: "der", type: "pkcs8" });
  assert.throws(() => getGatewayEvidenceSigningConfig({
    VANTA_GATEWAY_EVIDENCE_KEY_ID: "valid-key-id",
    VANTA_GATEWAY_EVIDENCE_SIGNING_KEY_BASE64: "not-base64",
  }));
  assert.throws(() => getGatewayEvidenceSigningConfig({
    VANTA_GATEWAY_EVIDENCE_KEY_ID: "valid-key-id",
    VANTA_GATEWAY_EVIDENCE_SIGNING_KEY_BASE64: rsaPrivateKey.toString("base64"),
  }));
});

test("reconciliation recovers an initialization response lost to VANTA by payment UUID", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    {
      nonce: "lost-init-response-reconcile-01",
      bodyOverrides: { intent_id: undefined },
    },
  ));
  const body = await responsePayload(response);

  assert.equal(response.status, 200);
  assert.equal(body.outcome, "payment_verified");
  assert.equal(body.intent_id, initialized.intent_id);
  assert.deepEqual(state.verificationCalls, [initialized.reference]);
  assert.equal(state.initializeCalls.length, 1);
});

test("wrong request identity terms fail closed without provider verification", async (t) => {
  const cases = [
    ["tenant", { tenant_id: "bundleup" }, "invalid"],
    ["payment UUID", { payment_id: "9f2a38f1-1a0c-4e29-84ed-bab2cb5a7351" }, "invalid"],
    ["order", { order_reference: "VNT-OTHER" }, "unresolved"],
    ["amount", { amount_minor: 1251 }, "unresolved"],
    ["currency", { currency: "USD" }, "invalid"],
    ["intent ID", { intent_id: "f".repeat(64) }, "unresolved"],
  ];
  for (const [label, bodyOverrides, outcome] of cases) {
    await t.test(label, async () => {
      resetState();
      const initialized = await (await gatewayRoute.POST(signedRequest())).json();
      const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
        initialized.intent_id,
        { nonce: `wrong-contract-${label.replaceAll(" ", "-")}-nonce-01`, bodyOverrides },
      ));
      if (outcome === "invalid") {
        assert.equal(response.status, 400);
      } else {
        assert.equal(response.status, 200);
        assert.equal((await responsePayload(response)).outcome, "unresolved");
      }
      assert.equal(state.verificationCalls.length, 0);
      assert.equal(state.initializeCalls.length, 1);
    });
  }
});

test("not_found is signed and does not authorize another initialization", async () => {
  resetState();
  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    "a".repeat(64),
    { nonce: "not-found-reconcile-nonce-01", bodyOverrides: { intent_id: undefined } },
  ));
  const body = await responsePayload(response);
  assert.equal(response.status, 200);
  assert.equal(body.outcome, "not_found");
  assert.equal(body.intent_id, null);
  assert.equal(state.initializeCalls.length, 0);
  assert.equal(state.verificationCalls.length, 0);
});

test("lost Firestore update acknowledgement is recovered from durable evidence", async () => {
  resetState({ failIntentUpdateAfterPersistCount: 1 });
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "persisted-ack-lost-reconcile" },
  ));
  const body = await responsePayload(response);
  assert.equal(response.status, 200);
  assert.equal(body.outcome, "payment_verified");
  assert.equal(state.intents.get(initialized.intent_id).status, "PAYMENT_VERIFIED");
  assert.equal(state.initializeCalls.length, 1);
});

test("reconciliation reports verified only when persisted evidence matches the intent", async (t) => {
  const invalidEvidenceCases = [
    ["missing evidence", () => ({})],
    ["incorrect provider reference", (intent) => validEvidence(intent, { providerReference: "other-reference" })],
    ["incorrect amount", (intent) => validEvidence(intent, { providerAmountMinor: intent.amountMinor + 1 })],
    ["incorrect currency", (intent) => validEvidence(intent, { providerCurrency: "USD" })],
    ["missing verification timestamp", (intent) => validEvidence(intent, { providerVerifiedAt: undefined })],
    ["invalid verification timestamp", (intent) => validEvidence(intent, { providerVerifiedAt: "not-a-timestamp" })],
  ];

  for (const [label, evidence] of invalidEvidenceCases) {
    await t.test(label, async () => {
      resetState();
      const initialized = await (await gatewayRoute.POST(signedRequest())).json();
      const intent = state.intents.get(initialized.intent_id);
      intent.status = "PAYMENT_VERIFIED";
      Object.assign(intent, evidence(intent));

      const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
        initialized.intent_id,
        { nonce: `persisted-evidence-${label.replaceAll(" ", "-")}` },
      ));
      const body = await responsePayload(response);

      assert.equal(response.status, 200);
      assert.equal(body.outcome, "unresolved");
      assert.equal(body.reason, "invalid_persisted_evidence");
      assert.equal(intent.status, "PAYMENT_VERIFIED");
      assert.equal(state.verificationCalls.length, 0);
      assert.equal(state.initializeCalls.length, 1);
    });
  }
});

test("reconciliation leaves an intent unresolved when provider terms mismatch", async (t) => {
  const cases = [
    ["reference", (intent) => ({ reference: `${intent.paystackReference}-other` })],
    ["amount", () => ({ amount: 1251 })],
    ["currency", () => ({ currency: "USD" })],
  ];
  for (const [label, mismatch] of cases) {
    await t.test(label, async () => {
      resetState();
      const initialized = await (await gatewayRoute.POST(signedRequest())).json();
      const intent = state.intents.get(initialized.intent_id);
      state.verificationResult = {
        status: "success",
        reference: intent.paystackReference,
        amount: intent.amountMinor,
        currency: intent.currency,
        ...mismatch(intent),
      };

      const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
        initialized.intent_id,
        { nonce: `mismatch-nonce-${label}-0001` },
      ));
      const body = await responsePayload(response);

      assert.equal(response.status, 200);
      assert.equal(body.outcome, "unresolved");
      assert.equal(intent.status, "INITIALIZED");
      assert.equal("providerVerificationStatus" in intent, false);
      assert.equal(state.initializeCalls.length, 1);
    });
  }
});

test("reconciliation distinguishes provider pending and failed from unresolved results", async (t) => {
  const cases = [
    ["pending", "pending"],
    ["failed", "failed"],
    ["missing transaction", "unresolved", { verificationError: new Error("transaction not found") }],
    ["timeout", "unresolved", { verificationError: new Error("Paystack request timed out") }],
    ["provider error", "unresolved", { verificationError: new Error("Paystack verification failed") }],
    ["malformed response", "unresolved", { verificationResult: { status: "success", amount: 1250, currency: "GHS" } }],
  ];

  for (const [label, expectedOutcome, overrides = {}] of cases) {
    await t.test(label, async () => {
      resetState();
      const initialized = await (await gatewayRoute.POST(signedRequest())).json();
      const intent = state.intents.get(initialized.intent_id);
      if (expectedOutcome === "pending" || expectedOutcome === "failed") {
        state.verificationResult = {
          status: expectedOutcome,
          reference: intent.paystackReference,
          amount: intent.amountMinor,
          currency: intent.currency,
          id: 8812,
        };
      } else {
        Object.assign(state, overrides);
      }

      const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
        initialized.intent_id,
        { nonce: `unresolved-nonce-${label.replaceAll(" ", "-")}` },
      ));
      const body = await responsePayload(response);

      assert.equal(response.status, 200);
      assert.equal(body.outcome, expectedOutcome);
      assert.equal(intent.status, "INITIALIZED");
      assert.equal("providerVerificationStatus" in intent, false);
      assert.equal(state.initializeCalls.length, 1);
    });
  }
});

test("reconciliation is tenant-scoped and uses the durable intent id", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  state.intents.get(initialized.intent_id).tenantId = "bundleup";

  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "reconcile-tenant-nonce-1" },
  ));

  assert.equal(response.status, 200);
  assert.equal((await responsePayload(response)).outcome, "unresolved");
  assert.equal(state.verificationCalls.length, 0);
  assert.equal(state.initializeCalls.length, 1);
});

test("stale reconciliation updates preserve newer intent state", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  state.intentUpdateHook = async (id) => {
    state.intents.get(id).status = "INITIALIZATION_UNKNOWN";
  };

  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "reconcile-stale-nonce-01" },
  ));
  const body = await responsePayload(response);

  assert.equal(response.status, 200);
  assert.equal(body.reason, "state_changed");
  assert.equal(state.intents.get(initialized.intent_id).status, "INITIALIZATION_UNKNOWN");
  assert.equal(state.initializeCalls.length, 1);
});

test("conditional-update conflict reports success only when the latest evidence is valid", async (t) => {
  for (const [label, evidenceOverrides, expectedOutcome] of [
    ["valid latest evidence", {}, "payment_verified"],
    ["invalid latest evidence", { providerCurrency: "USD" }, "unresolved"],
  ]) {
    await t.test(label, async () => {
      resetState();
      const initialized = await (await gatewayRoute.POST(signedRequest())).json();
      state.intentUpdateHook = async (id) => {
        const intent = state.intents.get(id);
        Object.assign(intent, validEvidence(intent, evidenceOverrides));
      };

      const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
        initialized.intent_id,
        { nonce: `latest-evidence-${label.replaceAll(" ", "-")}` },
      ));
      const body = await responsePayload(response);

      assert.equal(response.status, 200);
      assert.equal(body.outcome, expectedOutcome);
      assert.equal(state.intents.get(initialized.intent_id).status, "PAYMENT_VERIFIED");
      if (expectedOutcome === "unresolved") {
        assert.equal(body.reason, "invalid_persisted_evidence");
      } else {
        assert.equal(body.provider_status, "success");
      }
      assert.equal(state.initializeCalls.length, 1);
    });
  }
});

test("repeated reconciliation returns recorded evidence without another provider call", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  const first = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "reconcile-repeat-nonce-01" },
  ));
  const second = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "reconcile-repeat-nonce-02" },
  ));

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((await responsePayload(second)).outcome, "payment_verified");
  assert.equal(state.verificationCalls.length, 1);
  assert.equal(state.initializeCalls.length, 1);

  const initializeRetry = await gatewayRoute.POST(signedRequest({ nonce: "reconcile-init-retry-01" }));
  const initializeRetryBody = await initializeRetry.json();
  assert.equal(initializeRetry.status, 200);
  assert.equal(initializeRetryBody.status, "payment_verified");
  assert.equal(initializeRetryBody.evidence_only, true);
  assert.equal("authorization_url" in initializeRetryBody, false);
  assert.equal(state.initializeCalls.length, 1);
});

test("replayed reconciliation request nonce is rejected", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  const request = signedReconciliationRequest(initialized.intent_id, {
    nonce: "replayed-reconciliation-nonce",
  });
  const first = await gatewayReconcileRoute.POST(request.clone());
  const replay = await gatewayReconcileRoute.POST(request);

  assert.equal(first.status, 200);
  assert.equal(replay.status, 409);
  assert.equal(state.verificationCalls.length, 1);
  assert.equal(state.initializeCalls.length, 1);
});

test("initialization retry validates verified evidence and never initializes again", async (t) => {
  await t.test("valid evidence returns evidence-only response", async () => {
    resetState();
    const initialized = await (await gatewayRoute.POST(signedRequest())).json();
    const intent = state.intents.get(initialized.intent_id);
    Object.assign(intent, validEvidence(intent));

    const response = await gatewayRoute.POST(signedRequest({ nonce: "init-valid-evidence-retry" }));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.status, "payment_verified");
    assert.equal(body.evidence_only, true);
    assert.equal("authorization_url" in body, false);
    assert.equal(state.initializeCalls.length, 1);
  });

  await t.test("invalid evidence returns unresolved without claiming success", async () => {
    resetState();
    const initialized = await (await gatewayRoute.POST(signedRequest())).json();
    const intent = state.intents.get(initialized.intent_id);
    Object.assign(intent, validEvidence(intent, { providerAmountMinor: intent.amountMinor + 1 }));

    const response = await gatewayRoute.POST(signedRequest({ nonce: "init-invalid-evidence-retry" }));
    const body = await response.json();

    assert.equal(response.status, 409);
    assert.equal(body.status, "unresolved");
    assert.equal("evidence_only" in body, false);
    assert.equal("authorization_url" in body, false);
    assert.equal(intent.status, "PAYMENT_VERIFIED");
    assert.equal(state.initializeCalls.length, 1);
  });
});

test("a failed conditional reconciliation update does not claim verified evidence", async () => {
  resetState();
  const initialized = await (await gatewayRoute.POST(signedRequest())).json();
  state.failIntentUpdateCount = 1;

  const response = await gatewayReconcileRoute.POST(signedReconciliationRequest(
    initialized.intent_id,
    { nonce: "reconcile-update-failure-1" },
  ));
  const body = await responsePayload(response);

  assert.equal(response.status, 200);
  assert.equal(body.reason, "evidence_persistence_unconfirmed");
  assert.equal(state.intents.get(initialized.intent_id).status, "INITIALIZED");
  assert.equal("providerVerificationStatus" in state.intents.get(initialized.intent_id), false);
  assert.equal(state.initializeCalls.length, 1);
});

test("existing BundleUp initialization keeps its order-priced Paystack contract", async () => {
  resetState({
    checkoutOrder: {
      id: "bundleup-order-doc",
      publicReference: "BU-ABC123",
      paymentStatus: "PENDING",
      fulfillmentStatus: "PENDING",
      sellingPriceSnapshot: 12.5,
      recipientPhone: "0240000000",
    },
  });
  const response = await bundleUpInitializeRoute.POST(new Request("https://bundleup.example/api/payments/initialize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId: "BU-ABC123" }),
  }));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(body).sort(), ["access_code", "authorization_url", "orderId", "reference", "success"]);
  assert.equal(body.success, true);
  assert.equal(body.orderId, "BU-ABC123");
  assert.equal(state.initializeCalls.length, 1);
  assert.equal(state.initializeCalls[0].amountInPesewas, 1250);
  assert.equal(state.initializeCalls[0].callbackUrl, "https://bundleup.example/buy/callback");
  assert.equal(state.events.some((event) => event.type === "legacy-update" && event.collection === "orders"), true);
});
