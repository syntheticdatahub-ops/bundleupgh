import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  classifyPaystackChargeSuccess,
  classifyPaystackVerification,
  updateStatusUnlessSuccessful,
} from "../src/lib/payment-safety.ts";

test("accepts explicit success with matching amount and currency", () => {
  assert.deepEqual(
    classifyPaystackVerification({ status: "success", amount: 1250, currency: "GHS" }, 1250),
    { kind: "success" },
  );
});

test("does not accept unknown provider statuses", () => {
  assert.deepEqual(
    classifyPaystackVerification({ status: "authorized", amount: 1250, currency: "GHS" }, 1250),
    { kind: "invalid", reason: "status" },
  );
});

test("does not accept malformed verification results", () => {
  for (const verification of [undefined, null, "success", 1250, []]) {
    assert.deepEqual(
      classifyPaystackVerification(verification, 1250),
      { kind: "invalid", reason: "status" },
    );
  }
});

test("requires an explicitly present matching currency", () => {
  assert.deepEqual(
    classifyPaystackVerification({ status: "success", amount: 1250 }, 1250),
    { kind: "invalid", reason: "currency" },
  );
});

test("rejects amount mismatches", () => {
  assert.deepEqual(
    classifyPaystackVerification({ status: "success", amount: 1249, currency: "GHS" }, 1250),
    { kind: "invalid", reason: "amount" },
  );
});

test("rejects fractional provider amounts instead of rounding them", () => {
  assert.deepEqual(
    classifyPaystackVerification({ status: "success", amount: 1250.4, currency: "GHS" }, 1250),
    { kind: "invalid", reason: "amount" },
  );
});

test("rejects coerced string and array provider amounts", () => {
  for (const amount of ["1250", [1250]]) {
    assert.deepEqual(
      classifyPaystackVerification({ status: "success", amount, currency: "GHS" }, 1250),
      { kind: "invalid", reason: "amount" },
    );
  }
});

test("rejects missing, null, object, non-finite, and unsafe provider amounts", () => {
  for (const amount of [undefined, null, {}, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(
      classifyPaystackVerification({ status: "success", amount, currency: "GHS" }, 1250),
      { kind: "invalid", reason: "amount" },
    );
  }
});

test("rejects missing and incorrect currencies", () => {
  for (const currency of [undefined, null, "", "USD"]) {
    assert.deepEqual(
      classifyPaystackVerification({ status: "success", amount: 1250, currency }, 1250),
      { kind: "invalid", reason: "currency" },
    );
  }
});

test("rejects unsafe expected minor-unit amounts", () => {
  assert.deepEqual(
    classifyPaystackVerification({ status: "success", amount: Number.MAX_SAFE_INTEGER, currency: "GHS" }, Number.MAX_SAFE_INTEGER + 1),
    { kind: "invalid", reason: "amount" },
  );
});

test("webhook charge validation uses strict amount and currency validation", () => {
  assert.deepEqual(
    classifyPaystackChargeSuccess({ amount: 1250, currency: "GHS" }, 1250),
    { kind: "success" },
  );

  for (const amount of [1250.4, [1250], "1250", undefined, null, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      classifyPaystackChargeSuccess({ amount, currency: "GHS" }, 1250),
      { kind: "invalid", reason: "amount" },
    );
  }

  for (const currency of [undefined, null, "", "USD"]) {
    assert.deepEqual(
      classifyPaystackChargeSuccess({ amount: 1250, currency }, 1250),
      { kind: "invalid", reason: "currency" },
    );
  }

  for (const data of [undefined, null, "charge", 1250]) {
    assert.deepEqual(
      classifyPaystackChargeSuccess(data, 1250),
      { kind: "invalid", reason: "status" },
    );
  }
});

test("preserves legitimate pending mobile-money states", () => {
  for (const status of ["ongoing", "pay_offline", "processing", "pending"]) {
    assert.deepEqual(
      classifyPaystackVerification({ status }, 1250),
      { kind: "pending" },
    );
  }
});

test("classifies explicit failed transaction statuses as failed", () => {
  for (const status of ["failed", "cancelled"]) {
    assert.deepEqual(
      classifyPaystackVerification({ status }, 1250),
      { kind: "failed" },
    );
  }
});

test("does not overwrite a status already marked successful", async () => {
  let writeCalled = false;
  const updated = await updateStatusUnlessSuccessful({
    async read() {
      return { status: "SUCCESS", updateTime: "time-1" };
    },
    async write() {
      writeCalled = true;
      return true;
    },
  });

  assert.equal(updated, false);
  assert.equal(writeCalled, false);
});

test("recognizes a concurrent successful update as a duplicate", async () => {
  let reads = 0;
  const updated = await updateStatusUnlessSuccessful({
    async read() {
      reads += 1;
      return { status: reads === 1 ? "PENDING" : "SUCCESS", updateTime: `time-${reads}` };
    },
    async write() {
      return false;
    },
  });

  assert.equal(updated, false);
  assert.equal(reads, 2);
});

test("does not classify other conditional conflicts as successful duplicates", async () => {
  await assert.rejects(
    updateStatusUnlessSuccessful({
      async read() {
        return { status: "FAILED", updateTime: "time-1" };
      },
      async write() {
        return false;
      },
    }),
    /Conditional status update conflicted/,
  );
});

test("propagates Firestore read errors instead of treating them as duplicates", async () => {
  await assert.rejects(
    updateStatusUnlessSuccessful({
      async read() {
        throw new Error("Firestore unavailable");
      },
      async write() {
        return false;
      },
    }),
    /Firestore unavailable/,
  );
});

test("Paystack requests do not disable TLS certificate validation", async () => {
  const source = await readFile(new URL("../src/lib/paystack.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /rejectUnauthorized\s*:\s*false/);
});
