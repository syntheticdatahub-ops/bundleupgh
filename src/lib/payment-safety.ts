export type PaystackVerificationDecision =
  | { kind: "success" }
  | { kind: "pending" }
  | { kind: "failed" }
  | { kind: "invalid"; reason: "status" | "currency" | "amount" };

export function classifyPaystackVerification(
  verification: unknown,
  expectedAmount: number,
  expectedCurrency = "GHS",
): PaystackVerificationDecision {
  if (!verification || typeof verification !== "object") {
    return { kind: "invalid", reason: "status" };
  }

  const result = verification as Record<string, unknown>;
  const status = typeof result.status === "string" ? result.status.toLowerCase() : "";

  if (["ongoing", "pay_offline", "processing", "pending"].includes(status)) {
    return { kind: "pending" };
  }
  if (status === "failed" || status === "cancelled") {
    return { kind: "failed" };
  }
  if (status !== "success") {
    return { kind: "invalid", reason: "status" };
  }

  if (
    typeof result.currency !== "string" ||
    !result.currency.trim() ||
    result.currency.toUpperCase() !== expectedCurrency.toUpperCase()
  ) {
    return { kind: "invalid", reason: "currency" };
  }

  if (
    !Number.isSafeInteger(expectedAmount) ||
    typeof result.amount !== "number" ||
    !Number.isSafeInteger(result.amount) ||
    result.amount !== expectedAmount
  ) {
    return { kind: "invalid", reason: "amount" };
  }

  return { kind: "success" };
}

export function classifyPaystackChargeSuccess(
  data: unknown,
  expectedAmount: number,
  expectedCurrency = "GHS",
): PaystackVerificationDecision {
  if (!data || typeof data !== "object") {
    return { kind: "invalid", reason: "status" };
  }

  const charge = data as Record<string, unknown>;
  return classifyPaystackVerification({
    status: "success",
    amount: charge.amount,
    currency: charge.currency,
  }, expectedAmount, expectedCurrency);
}

export async function updateStatusUnlessSuccessful({
  read,
  write,
}: {
  read: () => Promise<{ status: unknown; updateTime: string }>;
  write: (updateTime: string) => Promise<boolean>;
}): Promise<boolean> {
  const current = await read();
  if (current.status === "SUCCESS") return false;
  if (!current.updateTime) {
    throw new Error("Cannot conditionally update a document without an update time.");
  }

  if (await write(current.updateTime)) return true;

  const latest = await read();
  if (latest.status === "SUCCESS") return false;
  throw new Error("Conditional status update conflicted with another document update.");
}
