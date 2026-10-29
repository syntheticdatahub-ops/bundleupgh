export function hasValidGatewayPaymentEvidence(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;

  const intent = value as Record<string, unknown>;
  if (
    intent.status !== "PAYMENT_VERIFIED" ||
    typeof intent.paystackReference !== "string" ||
    !intent.paystackReference ||
    !Number.isSafeInteger(intent.amountMinor) ||
    (intent.amountMinor as number) <= 0 ||
    intent.currency !== "GHS" ||
    intent.providerVerificationStatus !== "success" ||
    intent.providerReference !== intent.paystackReference ||
    !Number.isSafeInteger(intent.providerAmountMinor) ||
    intent.providerAmountMinor !== intent.amountMinor ||
    intent.providerCurrency !== intent.currency ||
    typeof intent.providerVerifiedAt !== "string"
  ) {
    return false;
  }

  const verifiedAt = new Date(intent.providerVerifiedAt);
  if (!Number.isFinite(verifiedAt.getTime()) || verifiedAt.toISOString() !== intent.providerVerifiedAt) {
    return false;
  }

  return intent.paystackTransactionId === undefined ||
    (typeof intent.paystackTransactionId === "string" && intent.paystackTransactionId.length > 0);
}
