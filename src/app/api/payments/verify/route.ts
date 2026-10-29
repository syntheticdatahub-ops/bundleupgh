import { NextResponse } from "next/server";
import { fsUpdate, fsConditionalClaimPayment, fsConditionalUpdateUnlessSuccessful } from "@/lib/firestore-rest";
import { extractPublicReferenceFromPaystackReference, getOrderByProviderReference, getOrderByPublicReference, getPaymentByOrderId } from "@/lib/orders";
import { processFulfillment } from "@/lib/fulfillment";
import { normalizePaystackAmount, verifyPaystackTransaction } from "@/lib/paystack";
import { classifyPaystackVerification } from "@/lib/payment-safety";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const reference = url.searchParams.get("reference") || url.searchParams.get("trxref") || "";

    if (!reference) {
      return NextResponse.json({ error: "Missing payment reference" }, { status: 400 });
    }

    let order = await getOrderByProviderReference(reference);
    if (!order) {
      const derivedPublicReference = extractPublicReferenceFromPaystackReference(reference);
      if (derivedPublicReference) {
        order = await getOrderByPublicReference(derivedPublicReference);
      }
    }

    if (!order) {
      return NextResponse.json({ error: "Order not found for this payment reference" }, { status: 404 });
    }

    if (order.paymentStatus === "SUCCESS") {
      return NextResponse.json({
        success: true,
        status: "already_paid",
        orderId: order.publicReference,
        reference,
        orderDetails: {
          bundle: order.bundleNameSnapshot,
          price: order.sellingPriceSnapshot,
          phone: order.recipientPhone,
          network: order.networkId,
        }
      });
    }

    const verification = await verifyPaystackTransaction(reference);
    const snapshotAmount = Number(order.sellingPriceSnapshot ?? 0);
    const expectedAmount = Math.round(snapshotAmount * 100);
    const decision = classifyPaystackVerification(verification, expectedAmount);

    if (decision.kind === "failed") {
      const payment = await getPaymentByOrderId(order.id);
      if (payment?.status === "SUCCESS") {
        return NextResponse.json({
          success: true,
          status: "already_paid",
          orderId: order.publicReference,
          reference,
          orderDetails: {
            bundle: order.bundleNameSnapshot,
            price: order.sellingPriceSnapshot,
            phone: order.recipientPhone,
            network: order.networkId,
          },
        });
      }

      const orderUpdated = await fsConditionalUpdateUnlessSuccessful(
        "orders",
        order.id,
        "paymentStatus",
        { paymentStatus: "FAILED" },
      );
      if (!orderUpdated) {
        return NextResponse.json({
          success: true,
          status: "already_paid",
          orderId: order.publicReference,
          reference,
          orderDetails: {
            bundle: order.bundleNameSnapshot,
            price: order.sellingPriceSnapshot,
            phone: order.recipientPhone,
            network: order.networkId,
          },
        });
      }

      if (payment) {
        await fsConditionalUpdateUnlessSuccessful("payments", payment.id, "status", {
          status: "FAILED",
          providerReference: reference,
          currency: verification.currency ?? "GHS",
          amount: normalizePaystackAmount(verification.amount) / 100,
        });
      }

      return NextResponse.json({ success: false, status: "failed", reference, orderId: order.publicReference });
    }

    // Paystack async states — common with Telecel/AirtelTigo mobile money where
    // the USSD approval completes AFTER the customer is redirected back to us.
    // These are NOT failures. The webhook (charge.success) will confirm payment.
    // Return 202 so the callback UI can show a "processing" state rather than an error.
    if (decision.kind === "pending") {
      return NextResponse.json(
        {
          success: false,
          status: "processing",
          message: "Your payment is being confirmed by your network. This usually takes 1–3 minutes for mobile money. Please check your order status shortly.",
          reference,
          orderId: order.publicReference,
        },
        { status: 202 }
      );
    }

    if (!Number.isFinite(snapshotAmount) || snapshotAmount <= 0) {
      return NextResponse.json(
        {
          error: "Order snapshot is missing or invalid. Please recreate the order and retry.",
          orderId: order.publicReference ?? order.id,
          reference,
        },
        { status: 400 }
      );
    }

    if (decision.kind === "invalid" && decision.reason === "status") {
      return NextResponse.json(
        {
          success: false,
          status: "processing",
          message: "Your payment status is still being confirmed. Please check your order status shortly.",
          reference,
          orderId: order.publicReference,
        },
        { status: 202 }
      );
    }

    const receivedAmount = normalizePaystackAmount(verification.amount);

    console.log("Paystack verification debug:", {
      reference,
      orderId: order.id,
      expectedAmount,
      receivedAmount,
      sellingPriceSnapshot: snapshotAmount,
      currency: verification.currency,
    });

    if (decision.kind === "invalid" && decision.reason === "amount") {
      return NextResponse.json(
        { error: "Payment amount mismatch", expected: expectedAmount, received: receivedAmount },
        { status: 400 }
      );
    }

    if (decision.kind === "invalid" && decision.reason === "currency") {
      return NextResponse.json({ error: "Currency mismatch" }, { status: 400 });
    }

    // Atomic conditional write — prevents double-fulfillment if webhook and
    // verify callback arrive concurrently for the same payment reference.
    const claimed = await fsConditionalClaimPayment(order.id, {
      paymentStatus: "SUCCESS",
      fulfillmentStatus: "PROCESSING",
      providerReference: reference,
    });
    if (!claimed) {
      // Already processed by the webhook — return success to the customer.
      return NextResponse.json({
        success: true,
        status: "already_paid",
        orderId: order.publicReference,
        reference,
        orderDetails: {
          bundle: order.bundleNameSnapshot,
          price: order.sellingPriceSnapshot,
          phone: order.recipientPhone,
          network: order.networkId,
        },
      });
    }

    const payment = await getPaymentByOrderId(order.id);
    if (payment) {
      await fsUpdate("payments", payment.id, {
        status: "SUCCESS",
        providerReference: reference,
        amount: order.sellingPriceSnapshot,
        currency: "GHS",
        paidAt: verification.paid_at ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }

    order.paymentStatus = "SUCCESS";
    order.fulfillmentStatus = "PROCESSING";
    await processFulfillment(order);

    return NextResponse.json({
      success: true,
      status: "success",
      orderId: order.publicReference,
      reference,
      fulfillmentStatus: order.fulfillmentStatus ?? "PROCESSING",
      orderDetails: {
        bundle: order.bundleNameSnapshot,
        price: order.sellingPriceSnapshot,
        phone: order.recipientPhone,
        network: order.networkId,
      }
    });
  } catch (error: any) {
    console.error("Paystack verify error:", error);
    return NextResponse.json(
      { error: error?.message ?? "Unable to verify payment" },
      { status: 500 }
    );
  }
}
