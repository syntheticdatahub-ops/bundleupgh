import { fsQuery, fsGet, fsAdd, fsUpdate, fsAggregateSum } from "./firestore-rest";
import { generatePhoneVariants } from "./phone";
import { decodeCursor as decodeCursorToken, decodeCursorState, encodeCursor as encodeCursorToken, encodeCursorState } from "./pagination";
import type { Order, Payment } from "@/types/domain";

function generateReference(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let ref = "BU-";
  for (let i = 0; i < 6; i++) ref += chars[Math.floor(Math.random() * chars.length)];
  return ref;
}

export async function getOrderById(id: string): Promise<Order | null> {
  const doc = await fsGet("orders", id);
  return (doc as Order) ?? null;
}

export async function getOrderByReference(reference: string): Promise<Order | null> {
  // Indexed path only. We intentionally do NOT fall back to a full getOrders()
  // scan on a miss: a single-document lookup must never escalate into reading
  // the entire /orders collection (Phase 1 audit fix).
  const docs = await fsQuery(
    "orders",
    [{ field: "publicReference", op: "EQUAL", value: reference }]
  );

  return (docs[0] as Order) ?? null;
}

export async function getOrderByPublicReference(reference: string): Promise<Order | null> {
  return getOrderByReference(reference);
}

export function extractPublicReferenceFromPaystackReference(reference: string): string | null {
  if (!reference) return null;

  const trimmed = reference.trim();
  const suffixIndex = trimmed.lastIndexOf("-");
  if (suffixIndex <= 4) return null;

  const candidate = trimmed.slice(4, suffixIndex);
  return candidate.startsWith("BU-") || candidate.startsWith("PAY-") ? candidate.replace(/^PAY-/, "") : candidate;
}

export async function getOrderByProviderReference(providerReference: string): Promise<Order | null> {
  const docs = await fsQuery(
    "orders",
    [{ field: "paymentReference", op: "EQUAL", value: providerReference }]
  );

  const match = (docs[0] as Order) ?? null;
  if (match) return match;

  // Fallback to legacy field
  const fallbackDocs = await fsQuery(
    "orders",
    [{ field: "providerReference", op: "EQUAL", value: providerReference }]
  );
  
  const fallbackMatchDoc = (fallbackDocs[0] as Order) ?? null;
  if (fallbackMatchDoc) return fallbackMatchDoc;

  const derivedPublicReference = extractPublicReferenceFromPaystackReference(providerReference);
  if (derivedPublicReference) {
    const orderByPublicReference = await getOrderByPublicReference(derivedPublicReference);
    if (orderByPublicReference) return orderByPublicReference;
  }

  // Removed full getOrders() fallback (Phase 1 audit fix): a payment/webhook
  // lookup that misses must return null rather than scan the entire collection.
  return null;
}

export async function getOrderByFulfillmentProviderReference(reference: string): Promise<Order | null> {
  const docs = await fsQuery(
    "orders",
    [{ field: "fulfillmentProviderReference", op: "EQUAL", value: reference }]
  );

  // Removed full getOrders() fallback (Phase 1 audit fix): a DataMart webhook
  // lookup that misses returns null (the caller stores the event and moves on)
  // instead of scanning the entire /orders collection.
  return (docs[0] as Order) ?? null;
}

export const DEFAULT_ADMIN_PAGE_SIZE = 25;
export const RECONCILIATION_PAGE_SIZE = 100;

export function encodeCursor(doc: Pick<Order, "id" | "createdAt">): string {
  return encodeCursorToken(doc, "orders");
}

export function decodeCursor(token: string): { id: string; createdAt: string; docPath: string } | null {
  return decodeCursorToken(token, "orders");
}

export { encodeCursorState, decodeCursorState };

export async function getOrders(): Promise<Order[]> {
  const docs = await fsQuery("orders", [], { field: "createdAt", direction: "DESCENDING" });
  return docs as Order[];
}

export async function getRecentOrders(limit = 10): Promise<Order[]> {
  const docs = await fsQuery("orders", [], { field: "createdAt", direction: "DESCENDING" }, limit);
  return docs as Order[];
}

export async function getOperationalOrders(): Promise<Order[]> {
  const { fsQuery } = await import("./firestore-rest");
  // Cap at 500 to avoid full-table scans on large datasets
  const docs = await fsQuery("orders", [], { field: "createdAt", direction: "DESCENDING" }, 500);
  return (docs as Order[])
    .filter((order) => {
      const status = (order.paymentStatus || "").toUpperCase();
      return status === "SUCCESS" || status === "PAID" || status === "NOT_APPLICABLE";
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export async function getPaidRevenueTotal(createdAtOrAfter?: string): Promise<number> {
  const filters = [
    { field: "paymentStatus", op: "IN", value: ["SUCCESS", "PAID"] },
    ...(createdAtOrAfter
      ? [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: createdAtOrAfter }]
      : []),
  ];

  try {
    return await fsAggregateSum("orders", "sellingPriceSnapshot", filters);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("requires an index")) {
      throw error;
    }

    console.warn("[Admin Revenue] Required Firestore revenue index is not ready; summing paid orders in pages.");
    const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    if (!projectId) {
      throw new Error("Cannot paginate paid orders without NEXT_PUBLIC_FIREBASE_PROJECT_ID.");
    }

    const pageSize = 500;
    let total = 0;
    for (const status of ["SUCCESS", "PAID"]) {
      let cursor: { values: Array<{ referenceValue: string }>; mode: "startAfter" } | undefined;
      while (true) {
        const page = await fsQuery(
          "orders",
          [{ field: "paymentStatus", op: "EQUAL", value: status }],
          { field: "__name__", direction: "ASCENDING" },
          pageSize,
          cursor,
        ) as Order[];

        for (const order of page) {
          if (createdAtOrAfter && new Date(order.createdAt).getTime() < new Date(createdAtOrAfter).getTime()) {
            continue;
          }
          total += Number(order.sellingPriceSnapshot ?? 0);
        }

        if (page.length < pageSize) break;
        const lastOrder = page[page.length - 1];
        cursor = {
          values: [{
            referenceValue: `projects/${projectId}/databases/(default)/documents/orders/${lastOrder.id}`,
          }],
          mode: "startAfter",
        };
      }
    }

    return total;
  }
}

/**
 * Returns the exact total estimated profit across all paid orders using
 * Firestore server-side aggregation on profitSnapshot — no document reads, no 500-row cap.
 * Falls back to paginated summing if the required index isn't ready yet.
 */
export async function getProfitTotal(createdAtOrAfter?: string): Promise<number> {
  const filters = [
    { field: "paymentStatus", op: "IN", value: ["SUCCESS", "PAID"] },
    ...(createdAtOrAfter
      ? [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: createdAtOrAfter }]
      : []),
  ];

  try {
    return await fsAggregateSum("orders", "profitSnapshot", filters);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("requires an index")) {
      throw error;
    }

    console.warn("[Admin Profit] Firestore profit index not ready; summing in pages.");
    const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    if (!projectId) {
      throw new Error("Cannot paginate profit without NEXT_PUBLIC_FIREBASE_PROJECT_ID.");
    }

    const pageSize = 500;
    let total = 0;
    for (const status of ["SUCCESS", "PAID"]) {
      let cursor: { values: Array<{ referenceValue: string }>; mode: "startAfter" } | undefined;
      while (true) {
        const page = await fsQuery(
          "orders",
          [{ field: "paymentStatus", op: "EQUAL", value: status }],
          { field: "__name__", direction: "ASCENDING" },
          pageSize,
          cursor,
        ) as Order[];

        for (const order of page) {
          if (createdAtOrAfter && new Date(order.createdAt).getTime() < new Date(createdAtOrAfter).getTime()) continue;
          total += Number(order.profitSnapshot ?? 0);
        }

        if (page.length < pageSize) break;
        const lastOrder = page[page.length - 1];
        cursor = {
          values: [{ referenceValue: `projects/${projectId}/databases/(default)/documents/orders/${lastOrder.id}` }],
          mode: "startAfter",
        };
      }
    }
    return total;
  }
}

/**
 * Returns the exact count of paid operational orders (paymentStatus SUCCESS or PAID)
 * using Firestore's server-side aggregation — no document reads, no 500-row cap.
 * Falls back to paginated counting if the required index isn't ready yet.
 */
export async function getPaidOrderCountTotal(createdAtOrAfter?: string): Promise<number> {
  const { fsCount } = await import("./firestore-rest");
  const filters: Array<{ field: string; op: string; value: unknown }> = [
    { field: "paymentStatus", op: "IN", value: ["SUCCESS", "PAID"] },
    ...(createdAtOrAfter
      ? [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: createdAtOrAfter }]
      : []),
  ];

  try {
    return await fsCount("orders", filters);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("requires an index")) {
      throw error;
    }

    console.warn("[Admin Metrics] Required Firestore count index is not ready; counting paid orders in pages.");
    const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    if (!projectId) {
      throw new Error("Cannot paginate paid orders without NEXT_PUBLIC_FIREBASE_PROJECT_ID.");
    }

    const pageSize = 500;
    let count = 0;
    for (const status of ["SUCCESS", "PAID"]) {
      let cursor: { values: Array<{ referenceValue: string }>; mode: "startAfter" } | undefined;
      while (true) {
        const page = await fsQuery(
          "orders",
          [{ field: "paymentStatus", op: "EQUAL", value: status }],
          { field: "__name__", direction: "ASCENDING" },
          pageSize,
          cursor,
        ) as Order[];

        for (const order of page) {
          if (createdAtOrAfter && new Date(order.createdAt).getTime() < new Date(createdAtOrAfter).getTime()) {
            continue;
          }
          count += 1;
        }

        if (page.length < pageSize) break;
        const lastOrder = page[page.length - 1];
        cursor = {
          values: [{
            referenceValue: `projects/${projectId}/databases/(default)/documents/orders/${lastOrder.id}`,
          }],
          mode: "startAfter",
        };
      }
    }

    return count;
  }
}

/**
 * Returns the exact count of delivered operational orders
 * (paymentStatus SUCCESS or PAID, fulfillmentStatus SUCCESS or DELIVERED)
 * using Firestore's server-side aggregation — no document reads, no 500-row cap.
 * Falls back to paginated counting if the required composite index isn't ready yet.
 */
export async function getDeliveredOrderCountTotal(createdAtOrAfter?: string): Promise<number> {
  const { fsCount, fsQuery: fsQ } = await import("./firestore-rest");
  // We need two separate counts (one per fulfillmentStatus) because Firestore
  // does not support two IN filters on different fields in a single query without
  // a composite index for each combination. Easiest: run two fsCount calls in parallel.
  const makeFilters = (fulfillmentStatus: string) => [
    { field: "paymentStatus", op: "IN", value: ["SUCCESS", "PAID"] },
    { field: "fulfillmentStatus", op: "EQUAL", value: fulfillmentStatus },
    ...(createdAtOrAfter
      ? [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: createdAtOrAfter }]
      : []),
  ];

  try {
    const [successCount, deliveredCount] = await Promise.all([
      fsCount("orders", makeFilters("SUCCESS")),
      fsCount("orders", makeFilters("DELIVERED")),
    ]);
    return successCount + deliveredCount;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("requires an index")) {
      throw error;
    }

    console.warn("[Admin Metrics] Firestore delivered count index not ready; counting in pages.");
    const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    if (!projectId) {
      throw new Error("Cannot paginate delivered orders without NEXT_PUBLIC_FIREBASE_PROJECT_ID.");
    }

    const pageSize = 500;
    let count = 0;
    for (const payStatus of ["SUCCESS", "PAID"]) {
      let cursor: { values: Array<{ referenceValue: string }>; mode: "startAfter" } | undefined;
      while (true) {
        const page = await fsQ(
          "orders",
          [{ field: "paymentStatus", op: "EQUAL", value: payStatus }],
          { field: "__name__", direction: "ASCENDING" },
          pageSize,
          cursor,
        ) as Order[];

        for (const order of page) {
          if (createdAtOrAfter && new Date(order.createdAt).getTime() < new Date(createdAtOrAfter).getTime()) continue;
          const fs = (order.fulfillmentStatus || "").toUpperCase();
          if (fs === "SUCCESS" || fs === "DELIVERED") count += 1;
        }

        if (page.length < pageSize) break;
        const lastOrder = page[page.length - 1];
        cursor = {
          values: [{ referenceValue: `projects/${projectId}/databases/(default)/documents/orders/${lastOrder.id}` }],
          mode: "startAfter",
        };
      }
    }
    return count;
  }
}

/**
 * Fetch all orders that need attention (FAILED or ON_HOLD) with a direct targeted query.
 * This avoids a full table scan for the stuck-orders counter on the Overview page.
 */
export async function getStuckOrders(): Promise<Order[]> {
  const { fsQuery } = await import("./firestore-rest");
  const [failed, onHold] = await Promise.all([
    fsQuery("orders", [
      { field: "paymentStatus", op: "EQUAL", value: "SUCCESS" },
      { field: "fulfillmentStatus", op: "EQUAL", value: "FAILED" },
    ]),
    fsQuery("orders", [
      { field: "paymentStatus", op: "EQUAL", value: "SUCCESS" },
      { field: "fulfillmentStatus", op: "EQUAL", value: "ON_HOLD" },
    ]),
  ]);
  const all = [...failed, ...onHold] as Order[];
  all.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return all;
}

export function getOperationalOrderMetrics(orders: Order[]): {
  totalOrders: number;
  totalRevenue: number;
  deliveredOrders: number;
  pendingOrders: number;
  failedOrders: number;
  estimatedProfit: number;
} {
  const deliveredOrders = orders.filter((order) => {
    const status = (order.fulfillmentStatus || "").toUpperCase();
    return status === "SUCCESS" || status === "DELIVERED";
  }).length;

  const pendingOrders = orders.filter((order) => {
    const status = (order.fulfillmentStatus || "").toUpperCase();
    return status === "PROCESSING" || status === "ON_HOLD" || status === "PENDING";
  }).length;

  const failedOrders = orders.filter((order) => {
    const status = (order.fulfillmentStatus || "").toUpperCase();
    return status === "FAILED" || status === "REFUND_PENDING" || status === "REFUNDED";
  }).length;

  return {
    totalOrders: orders.length,
    totalRevenue: orders.reduce((sum, order) => sum + Number(order.sellingPriceSnapshot ?? 0), 0),
    deliveredOrders,
    pendingOrders,
    failedOrders,
    estimatedProfit: orders.reduce((sum, order) => sum + Number(order.profitSnapshot ?? 0), 0),
  };
}

export function getNetworkBreakdownStats(
  networks: Array<{ id: string; name: string; color?: string }>,
  orders: Order[],
): Array<{ network: string; color?: string; orders: number; revenue: number }> {
  const grouped = new Map<string, { network: string; color?: string; orders: number; revenue: number }>();

  for (const net of networks) {
    grouped.set(net.id, { network: net.name, color: net.color, orders: 0, revenue: 0 });
  }

  for (const order of orders) {
    const key = order.networkId;
    const entry = grouped.get(key);
    if (!entry) continue;

    entry.orders += 1;
    entry.revenue += Number(order.sellingPriceSnapshot ?? 0);
  }

  return Array.from(grouped.values())
    .filter((entry) => entry.orders > 0)
    .sort((a, b) => b.orders - a.orders);
}

export async function getOrdersPage({
  page = 1,
  pageSize = DEFAULT_ADMIN_PAGE_SIZE,
  cursor,
}: {
  page?: number;
  pageSize?: number;
  cursor?: string | null;
}): Promise<{
  orders: Order[];
  hasNextPage: boolean;
  page: number;
  pageSize: number;
  nextCursor?: string;
}> {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.max(1, Number(pageSize) || DEFAULT_ADMIN_PAGE_SIZE);
  const cursorChain = decodeCursorState(cursor);
  const activeCursorToken = safePage > 1 ? cursorChain[safePage - 2] ?? null : null;
  const decodedCursor = activeCursorToken ? decodeCursor(activeCursorToken) : null;

  const orderBy = [
    { field: "createdAt", direction: "DESCENDING" as const },
    { field: "__name__", direction: "DESCENDING" as const },
  ];

  const docs = await fsQuery(
    "orders",
    [],
    orderBy,
    safePageSize + 1,
    decodedCursor
      ? {
          values: [decodedCursor.createdAt, { referenceValue: decodedCursor.docPath }],
          mode: "startAfter",
        }
      : undefined,
  );

  const orders = (docs.slice(0, safePageSize) as Order[]) ?? [];
  const hasNextPage = docs.length > safePageSize;

  return {
    orders,
    hasNextPage,
    page: safePage,
    pageSize: safePageSize,
    nextCursor: hasNextPage && orders.length > 0 ? encodeCursor(orders[orders.length - 1]) : undefined,
  };
}

export async function getReconciliationOrdersPage(
  afterId?: string,
): Promise<{ orders: Order[]; hasMore: boolean; nextCursor?: string }> {
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? process.env.FIREBASE_PROJECT_ID ?? "unknown-project";
  const docs = await fsQuery(
    "orders",
    [{ field: "fulfillmentStatus", op: "EQUAL", value: "PROCESSING" }],
    { field: "__name__", direction: "ASCENDING" },
    RECONCILIATION_PAGE_SIZE + 1,
    afterId
      ? {
          values: [{
            referenceValue: `projects/${projectId}/databases/(default)/documents/orders/${afterId}`,
          }],
          mode: "startAfter",
        }
      : undefined,
  );

  const hasMore = docs.length > RECONCILIATION_PAGE_SIZE;
  const orders = docs.slice(0, RECONCILIATION_PAGE_SIZE) as Order[];
  return {
    orders,
    hasMore,
    nextCursor: hasMore ? orders[orders.length - 1]?.id : undefined,
  };
}

export async function getFilteredOrders(paymentFilter: string, fulfillmentFilter: string, networkFilter: string): Promise<Order[]> {
  const where: any[] = [];
  
  if (paymentFilter === "OPERATIONAL") {
    where.push({ field: "paymentStatus", op: "IN", value: ["SUCCESS", "PAID", "NOT_APPLICABLE"] });
  } else if (paymentFilter && paymentFilter !== "ALL") {
    where.push({ field: "paymentStatus", op: "EQUAL", value: paymentFilter });
  }

  if (fulfillmentFilter && fulfillmentFilter !== "ALL") {
    where.push({ field: "fulfillmentStatus", op: "EQUAL", value: fulfillmentFilter });
  }

  if (networkFilter && networkFilter !== "ALL") {
    where.push({ field: "networkId", op: "EQUAL", value: networkFilter });
  }

  // Fetch without orderBy so it doesn't require composite indexes for every filter combo!
  // Cap at 500 to prevent runaway reads — no admin needs to page through more than 500 filtered results at once
  const docs = await fsQuery("orders", where, undefined, 500);
  const orders = docs as Order[];
  
  // Sort them descending by date
  orders.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  
  return orders;
}

/**
 * Look up orders by recipient phone across every stored phone representation.
 *
 * Orders are created with whatever phone format the customer submitted
 * (e.g. "024...", "+233...", "233..." or "9..."), and manual fulfillment
 * normalizes to the local format. The same logical number can therefore be
 * stored under several distinct string representations, so we generate the
 * unique variant set and query ONLY each distinct value, merging by document id.
 * This guarantees a single lookup never issues a duplicate Firestore query for
 * the same effective phone number, and avoids the over-broad whole-collection
 * scan approach.
 */
export async function findOrdersByRecipientPhone(rawPhone: string): Promise<any[]> {
  const variants = Array.from(new Set(generatePhoneVariants(rawPhone)));
  const seen = new Set<string>();
  const allOrders: any[] = [];

  for (const variant of variants) {
    const docs = await fsQuery("orders", [{ field: "recipientPhone", op: "EQUAL", value: variant }]);
    for (const doc of docs) {
      if (!seen.has(doc.id)) {
        seen.add(doc.id);
        allOrders.push(doc);
      }
    }
  }

  return allOrders;
}

export async function createOrder(
  data: Omit<Order, "id" | "publicReference" | "createdAt" | "updatedAt">
): Promise<Order> {
  const publicReference = generateReference();
  const doc = await fsAdd("orders", {
    ...data,
    publicReference,
  });
  return doc as Order;
}

export async function updateOrderStatus(
  orderId: string,
  paymentStatus: Order["paymentStatus"],
  fulfillmentStatus: Order["fulfillmentStatus"]
): Promise<void> {
  await fsUpdate("orders", orderId, { paymentStatus, fulfillmentStatus });
}

export async function getPaymentByOrderId(orderId: string): Promise<Payment | null> {
  const docs = await fsQuery("payments", [{ field: "orderId", op: "EQUAL", value: orderId }]);
  return (docs[0] as Payment) ?? null;
}

export async function getSuccessfulOrdersCount(): Promise<number> {
  const { fsCount } = await import("./firestore-rest");
  return fsCount("orders", [
    { field: "fulfillmentStatus", op: "EQUAL", value: "SUCCESS" },
  ]);
}

export async function createPayment(
  data: Omit<Payment, "id" | "createdAt" | "updatedAt">
): Promise<Payment> {
  const doc = await fsAdd("payments", data);
  return doc as Payment;
}
