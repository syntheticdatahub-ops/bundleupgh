/**
 * Firestore REST client â€” bypasses gRPC to work around SSL certificate
 * verification issues in environments where the system root CA is not
 * trusted by Node.js (common on corporate/Windows machines).
 *
 * Uses Node's native `https` module with rejectUnauthorized: false
 * so that it can connect to Google APIs regardless of the local cert chain.
 */
import * as https from "https";
import { createSign } from "crypto";
import fs from "node:fs";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { updateStatusUnlessSuccessful } from "./payment-safety";

const envPath = path.resolve(process.cwd(), ".env.local");
if (fs.existsSync(envPath)) {
  loadEnv({ path: envPath });
}

const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "";
const clientEmail = process.env.FIREBASE_CLIENT_EMAIL ?? "";
const privateKey = (process.env.FIREBASE_PRIVATE_KEY ?? "")
  .replace(/\\r\\n/g, "\n")
  .replace(/\\n/g, "\n")
  .replace(/\r/g, "\n");

function ensureFirebaseConfig() {
  if (!projectId || !clientEmail || !privateKey || !privateKey.includes("BEGIN PRIVATE KEY")) {
    throw new Error(
      "Firebase REST config is missing or malformed. Required env vars: NEXT_PUBLIC_FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY."
    );
  }
}

// SSL bypass agent â€” required for Windows machines with broken CA chains
const agent = new https.Agent({ 
  rejectUnauthorized: process.env.NODE_ENV === "production",
  keepAlive: true,
  maxSockets: 100,
});

export function httpsRequest(options: https.RequestOptions, body?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request({ ...options, agent, family: 4 }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => {
      req.destroy(new Error("Request timed out"));
    });
    if (body) req.write(body);
    req.end();
  });
}

// Cache the token with expiry so we don't re-fetch on every request
let cachedToken: { token: string; expiresAt: number } | null = null;

export async function getAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) {
    return cachedToken.token;
  }

  ensureFirebaseConfig();

  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  })).toString("base64url");

  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${payload}`);
  const signature = sign.sign(privateKey, "base64url");
  const jwt = `${header}.${payload}.${signature}`;

  const body = `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`;
  const response = await httpsRequest({
    hostname: "oauth2.googleapis.com",
    path: "/token",
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": Buffer.byteLength(body),
    },
  }, body);

  const data = JSON.parse(response);
  if (!data.access_token) throw new Error(`Auth failed: ${JSON.stringify(data)}`);

  cachedToken = { token: data.access_token, expiresAt: (now + 3500) * 1000 };
  return data.access_token;
}

function toFirestoreValue(v: any): any {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFirestoreValue) } };
  if (typeof v === "object") {
    if (typeof v.referenceValue === "string") return { referenceValue: v.referenceValue };
    if (typeof v.__firestoreRefPath === "string") return { referenceValue: v.__firestoreRefPath };
    const fields: Record<string, any> = {};
    for (const [k, val] of Object.entries(v)) fields[k] = toFirestoreValue(val);
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function fromFirestoreValue(v: any): any {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue?.values ?? []).map(fromFirestoreValue);
  if ("mapValue" in v) return fromFields(v.mapValue?.fields ?? {});
  return null;
}

function fromFields(fields: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields)) result[k] = fromFirestoreValue(v);
  return result;
}

function docToObject(doc: any): any {
  const id = doc.name?.split("/").pop() ?? "";
  return { id, ...fromFields(doc.fields ?? {}) };
}

// â”€â”€ Public API â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const BASE = "firestore.googleapis.com";
const dbPath = (path: string) =>
  `/v1/projects/${projectId}/databases/(default)/documents/${path}`;

export async function fsGet(collection: string, docId: string): Promise<any | null> {
  const token = await getAccessToken();
  const response = await httpsRequest({
    hostname: BASE,
    path: dbPath(`${collection}/${docId}`),
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  const doc = JSON.parse(response);
  if (doc.error) return null;
  return docToObject(doc);
}

function buildWhereClause(
  filters: Array<{ field: string; op: string; value: any }> = [],
  groupOp: "AND" | "OR" = "AND",
): any | undefined {
  if (filters.length === 0) return undefined;
  if (filters.length === 1) {
    return {
      fieldFilter: {
        field: { fieldPath: filters[0].field },
        op: filters[0].op,
        value: toFirestoreValue(filters[0].value),
      },
    };
  }

  return {
    compositeFilter: {
      op: groupOp,
      filters: filters.map((f) => ({
        fieldFilter: {
          field: { fieldPath: f.field },
          op: f.op,
          value: toFirestoreValue(f.value),
        },
      })),
    },
  };
}

function buildOrderByClauses(orderBy?: { field: string; direction?: "ASCENDING" | "DESCENDING" } | Array<{ field: string; direction?: "ASCENDING" | "DESCENDING" }>) {
  const entries = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  return entries.map((o) => ({
    field: { fieldPath: o.field },
    direction: o.direction ?? "ASCENDING",
  }));
}

export async function fsQuery(
  collection: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  orderBy?: { field: string; direction?: "ASCENDING" | "DESCENDING" } | Array<{ field: string; direction?: "ASCENDING" | "DESCENDING" }>,
  limit?: number,
  cursor?: { values: any[]; mode?: "startAt" | "startAfter" },
): Promise<any[]> {
  const token = await getAccessToken();
  const where = buildWhereClause(filters);

  let cursorObj = {};
  if (cursor?.values?.length) {
    cursorObj = {
      startAt: {
        values: cursor.values.map((v) => toFirestoreValue(v)),
        before: cursor.mode === "startAt",
      },
    };
  }

  const body: any = {
    structuredQuery: {
      from: [{ collectionId: collection }],
      ...(where ? { where } : {}),
      ...(orderBy ? { orderBy: buildOrderByClauses(orderBy) } : {}),
      ...cursorObj,
      ...(limit ? { limit } : {}),
    },
  };

  const bodyStr = JSON.stringify(body);
  const response = await httpsRequest({
    hostname: BASE,
    path: `/v1/projects/${projectId}/databases/(default)/documents:runQuery`,
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
    },
  }, bodyStr);

  let results;
  try {
    results = JSON.parse(response);
  } catch (e) {
    throw new Error("Invalid JSON from Firestore runQuery: " + response);
  }

  // Handle single object error
  if (!Array.isArray(results) && results.error) {
    console.error("Firestore runQuery Error:", results.error);
    throw new Error(`Firestore query failed: ${results.error.message || JSON.stringify(results.error)}`);
  }

  // Handle array-wrapped error (common in runQuery)
  if (Array.isArray(results) && results.length > 0 && results[0].error) {
    console.error("Firestore runQuery Error:", results[0].error);
    throw new Error(`Firestore query failed: ${results[0].error.message || JSON.stringify(results[0].error)}`);
  }

  if (!Array.isArray(results)) return [];
  return results
    .filter((r: any) => r.document)
    .map((r: any) => docToObject(r.document));
}

export async function fsAggregateSum(
  collection: string,
  fieldPath: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  groupOp: "AND" | "OR" = "AND",
): Promise<number> {
  const token = await getAccessToken();
  const where = buildWhereClause(filters, groupOp);

  const body = {
    structuredAggregationQuery: {
      structuredQuery: {
        from: [{ collectionId: collection }],
        ...(where ? { where } : {}),
      },
      aggregations: [{ alias: "sum", sum: { field: { fieldPath } } }],
    },
  };

  const bodyStr = JSON.stringify(body);
  const response = await httpsRequest({
    hostname: BASE,
    path: `/v1/projects/${projectId}/databases/(default)/documents:runAggregationQuery`,
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
    },
  }, bodyStr);

  let data: unknown;
  try {
    data = JSON.parse(response);
  } catch {
    throw new Error(`Invalid JSON from Firestore aggregation query: ${response}`);
  }

  const responseEntries = (Array.isArray(data) ? data : [data]).filter(
    (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
  );
  const responseEntry = responseEntries.find(
    (entry): entry is Record<string, unknown> =>
      "result" in entry || "error" in entry,
  );
  if (!responseEntry) {
    if (responseEntries.some((entry) => typeof entry.readTime === "string")) return 0;
    throw new Error("Firestore aggregation response did not contain a result.");
  }

  const error = responseEntry.error;
  if (typeof error === "object" && error !== null) {
    const errorMessage = "message" in error && typeof error.message === "string"
      ? error.message
      : JSON.stringify(error);
    throw new Error(`Firestore aggregation failed: ${errorMessage}`);
  }

  const result = typeof responseEntry.result === "object" && responseEntry.result !== null
    ? responseEntry.result
    : responseEntry;
  const aggregateFields = "aggregateFields" in result && typeof result.aggregateFields === "object" && result.aggregateFields !== null
    ? result.aggregateFields
    : null;
  const sum = aggregateFields && "sum" in aggregateFields && typeof aggregateFields.sum === "object" && aggregateFields.sum !== null
    ? aggregateFields.sum
    : null;
  const aggregateValue = sum && "doubleValue" in sum
    ? sum.doubleValue
    : sum && "integerValue" in sum
      ? sum.integerValue
      : undefined;
  if (typeof aggregateValue !== "number" && typeof aggregateValue !== "string") {
    throw new Error("Firestore aggregation response did not contain the requested sum.");
  }

  const total = Number(aggregateValue);
  if (!Number.isFinite(total)) {
    throw new Error("Firestore aggregation response contained an invalid sum.");
  }
  return total;
}

export async function fsCount(
  collection: string,
  filters: Array<{ field: string; op: string; value: any }> = [],
  groupOp: "AND" | "OR" = "AND",
): Promise<number> {
  const token = await getAccessToken();
  const where = buildWhereClause(filters, groupOp);

  const body = {
    structuredAggregationQuery: {
      structuredQuery: {
        from: [{ collectionId: collection }],
        ...(where ? { where } : {}),
      },
      aggregations: [{ alias: "count", count: {} }],
    },
  };

  const bodyStr = JSON.stringify(body);
  let response: string;
  response = await httpsRequest({
    hostname: BASE,
    path: `/v1/projects/${projectId}/databases/(default)/documents:runAggregationQuery`,
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
    },
  }, bodyStr);

  let data: unknown;
  try {
    data = JSON.parse(response);
  } catch {
    throw new Error(`Invalid JSON from Firestore count query: ${response}`);
  }

  const responseEntries = (Array.isArray(data) ? data : [data]).filter(
    (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
  );
  const responseEntry = responseEntries.find(
    (entry): entry is Record<string, unknown> => "result" in entry || "error" in entry,
  );

  if (!responseEntry) {
    // readTime-only response means zero results
    if (responseEntries.some((entry) => typeof entry.readTime === "string")) return 0;
    throw new Error("Firestore count aggregation response did not contain a result.");
  }

  const error = responseEntry.error;
  if (typeof error === "object" && error !== null) {
    const errorMessage = "message" in error && typeof error.message === "string"
      ? error.message
      : JSON.stringify(error);
    throw new Error(`Firestore count aggregation failed: ${errorMessage}`);
  }

  const result = responseEntry.result as Record<string, unknown> | undefined;
  const aggregateFields = result?.aggregateFields as Record<string, unknown> | undefined;
  const countField = aggregateFields?.count as Record<string, unknown> | undefined;
  const integerValue = countField?.integerValue ?? countField?.doubleValue;
  return Number(integerValue ?? 0);
}

export async function fsSet(collection: string, docId: string, data: Record<string, any>, merge: boolean = false): Promise<any> {
  const token = await getAccessToken();
  const now = new Date().toISOString();
  
  const payloadData = { ...data, updatedAt: now };
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(payloadData)) {
    fields[k] = toFirestoreValue(v);
  }
  
  let path = dbPath(`${collection}/${docId}`);
  if (merge) {
    const maskParams = Object.keys(payloadData).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
    path += `?${maskParams}`;
  }

  const bodyStr = JSON.stringify({ fields });
  const response = await httpsRequest({
    hostname: BASE,
    path,
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
    },
  }, bodyStr);
  
  const doc = JSON.parse(response);
  if (doc.error) throw new Error(JSON.stringify(doc.error));
  return docToObject(doc);
}

export async function fsAdd(collection: string, data: Record<string, any>): Promise<any> {
  const token = await getAccessToken();
  const now = new Date().toISOString();
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries({ ...data, createdAt: now, updatedAt: now })) {
    fields[k] = toFirestoreValue(v);
  }
  const bodyStr = JSON.stringify({ fields });
  const response = await httpsRequest({
    hostname: BASE,
    path: dbPath(collection),
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
    },
  }, bodyStr);
  const doc = JSON.parse(response);
  if (doc.error) throw new Error(JSON.stringify(doc.error));
  return docToObject(doc);
}

export async function fsUpdate(collection: string, docId: string, data: Record<string, any>): Promise<void> {
  await fsSet(collection, docId, data, true);
}

type GatewayFirestoreDocument = {
  error?: { code?: number; status?: string };
  fields?: Record<string, unknown>;
  name?: string;
  updateTime?: string;
};

export async function fsGatewayGetDocument(
  collection: string,
  docId: string,
): Promise<(Record<string, unknown> & { id: string; updateTime: string }) | null> {
  const token = await getAccessToken();
  const response = await httpsRequest({
    hostname: BASE,
    path: dbPath(`${collection}/${docId}`),
    method: "GET",
    headers: { Authorization: "Bearer " + token },
  });

  let doc: GatewayFirestoreDocument;
  try {
    doc = JSON.parse(response);
  } catch {
    throw new Error("Invalid JSON from Firestore document lookup.");
  }
  if (doc.error?.code === 404 || doc.error?.status === "NOT_FOUND") return null;
  if (doc.error) throw new Error("Firestore document lookup failed.");
  if (typeof doc.updateTime !== "string") {
    throw new Error("Firestore document lookup did not include an update time.");
  }
  return {
    ...(docToObject(doc) as Record<string, unknown> & { id: string }),
    updateTime: doc.updateTime,
  };
}

export async function fsGatewayFindIntentsByReference(
  reference: string,
): Promise<Array<Record<string, unknown> & { id: string }>> {
  const token = await getAccessToken();
  const body = JSON.stringify({
    structuredQuery: {
      from: [{ collectionId: "gateway_payment_intents" }],
      where: {
        fieldFilter: {
          field: { fieldPath: "paystackReference" },
          op: "EQUAL",
          value: toFirestoreValue(reference),
        },
      },
      limit: 2,
    },
  });
  const response = await httpsRequest({
    hostname: BASE,
    path: `/v1/projects/${projectId}/databases/(default)/documents:runQuery`,
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  }, body);

  let results: Array<{ document?: GatewayFirestoreDocument; error?: { message?: string } }>;
  try {
    results = JSON.parse(response);
  } catch {
    throw new Error("Invalid JSON from gateway intent reference lookup.");
  }
  if (!Array.isArray(results)) {
    throw new Error("Invalid response from gateway intent reference lookup.");
  }
  const error = results.find((result) => result.error);
  if (error?.error) {
    throw new Error("Gateway intent reference lookup failed.");
  }

  return results
    .filter((result): result is { document: GatewayFirestoreDocument } => Boolean(result.document))
    .map(({ document }) => ({
      ...docToObject(document),
      id: document.name?.split("/").pop() ?? "",
    }));
}

export async function fsGatewayCreateDocument(
  collection: string,
  docId: string,
  data: Record<string, unknown>,
): Promise<boolean> {
  const token = await getAccessToken();
  const now = new Date().toISOString();
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries({ ...data, createdAt: data.createdAt ?? now, updatedAt: now })) {
    fields[key] = toFirestoreValue(value);
  }

  const body = JSON.stringify({ fields });
  const response = await httpsRequest({
    hostname: BASE,
    path: `${dbPath(`${collection}/${docId}`)}?currentDocument.exists=false`,
    method: "PATCH",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  }, body);

  let doc: GatewayFirestoreDocument;
  try {
    doc = JSON.parse(response);
  } catch {
    throw new Error("Invalid JSON from Firestore create-only write.");
  }
  if (!doc.error) return true;
  if (
    doc.error?.code === 409 ||
    doc.error?.status === "ALREADY_EXISTS" ||
    doc.error?.status === "FAILED_PRECONDITION"
  ) return false;
  throw new Error("Firestore create-only write failed.");
}

export async function fsGatewayUpdateDocumentIfStatus(
  collection: string,
  docId: string,
  expectedStatus: string,
  updateData: Record<string, unknown>,
): Promise<boolean> {
  const current = await fsGatewayGetDocument(collection, docId);
  if (!current || current.status !== expectedStatus) return false;

  const token = await getAccessToken();
  const payloadData = { ...updateData, updatedAt: new Date().toISOString() };
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payloadData)) {
    fields[key] = toFirestoreValue(value);
  }
  const updateMask = Object.keys(payloadData)
    .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
    .join("&");
  const precondition = `currentDocument.updateTime=${encodeURIComponent(current.updateTime)}`;
  const body = JSON.stringify({ fields });
  const response = await httpsRequest({
    hostname: BASE,
    path: `${dbPath(`${collection}/${docId}`)}?${updateMask}&${precondition}`,
    method: "PATCH",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  }, body);

  let doc: GatewayFirestoreDocument;
  try {
    doc = JSON.parse(response);
  } catch {
    throw new Error("Invalid JSON from Firestore conditional update.");
  }
  if (!doc.error) return true;
  if (doc.error?.code === 409 || doc.error?.status === "ABORTED" || doc.error?.status === "FAILED_PRECONDITION") {
    return false;
  }
  throw new Error("Firestore conditional update failed.");
}

/**
 * Conditionally updates an order's paymentStatus to "SUCCESS" only if it is
 * currently NOT already "SUCCESS". Uses Firestore REST precondition
 * (currentDocument.updateTime) to make this safe against concurrent requests.
 *
 * Returns false only when the latest order status is already SUCCESS.
 * Other concurrent changes and Firestore errors are surfaced to the caller.
 */
export async function fsConditionalClaimPayment(
  orderId: string,
  updateData: Record<string, any>,
): Promise<boolean> {
  // 1. Read the current order to get its updateTime (used as precondition)
  const token = await getAccessToken();
  const getResponse = await httpsRequest({
    hostname: BASE,
    path: dbPath(`orders/${orderId}`),
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  const currentDoc = JSON.parse(getResponse);
  if (currentDoc.error) throw new Error(JSON.stringify(currentDoc.error));
  if (typeof currentDoc.updateTime !== "string") {
    throw new Error(`Firestore order ${orderId} has no update time.`);
  }

  // 2. If already SUCCESS, don't proceed
  const currentPaymentStatus = fromFirestoreValue(currentDoc.fields?.paymentStatus);
  if (currentPaymentStatus === "SUCCESS") return false;

  // 3. Attempt conditional PATCH using the current updateTime as precondition
  const updateTime = currentDoc.updateTime;
  const now = new Date().toISOString();
  const payloadData = { ...updateData, updatedAt: now };
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(payloadData)) {
    fields[k] = toFirestoreValue(v);
  }

  const maskParams = Object.keys(payloadData)
    .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
    .join("&");
  const preconditionParam = `currentDocument.updateTime=${encodeURIComponent(updateTime)}`;
  const path = `${dbPath(`orders/${orderId}`)}?${maskParams}&${preconditionParam}`;

  const bodyStr = JSON.stringify({ fields });
  const response = await httpsRequest({
    hostname: BASE,
    path,
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bodyStr),
    },
  }, bodyStr);

  const doc = JSON.parse(response);
  // HTTP 409 means precondition failed â€” another request already updated the doc
  if (doc.error) {
    const code = doc.error?.code ?? 0;
    if (code === 409 || doc.error?.status === "ABORTED" || doc.error?.status === "FAILED_PRECONDITION") {
      const latestResponse = await httpsRequest({
        hostname: BASE,
        path: dbPath(`orders/${orderId}`),
        method: "GET",
        headers: { Authorization: "Bearer " + token },
      });
      const latestDoc = JSON.parse(latestResponse);
      if (latestDoc.error) throw new Error(JSON.stringify(latestDoc.error));
      if (fromFirestoreValue(latestDoc.fields?.paymentStatus) === "SUCCESS") return false;
      throw new Error("Conditional payment claim conflicted with another order update.");
    }
    throw new Error(JSON.stringify(doc.error));
  }
  return true;
}

export async function fsConditionalUpdateUnlessSuccessful(
  collection: string,
  docId: string,
  statusField: "paymentStatus" | "status",
  updateData: Record<string, unknown>,
): Promise<boolean> {
  const token = await getAccessToken();
  const now = new Date().toISOString();
  const payloadData = { ...updateData, updatedAt: now };
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payloadData)) {
    fields[key] = toFirestoreValue(value);
  }

  const maskParams = Object.keys(payloadData)
    .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
    .join("&");

  const read = async () => {
    const response = await httpsRequest({
      hostname: BASE,
      path: dbPath(`${collection}/${docId}`),
      method: "GET",
      headers: { Authorization: "Bearer " + token },
    });
    const doc = JSON.parse(response);
    if (doc.error) throw new Error(JSON.stringify(doc.error));
    if (typeof doc.updateTime !== "string") {
      throw new Error(`Firestore document ${collection}/${docId} has no update time.`);
    }
    return {
      status: fromFirestoreValue(doc.fields?.[statusField]),
      updateTime: doc.updateTime,
    };
  };

  return updateStatusUnlessSuccessful({
    read,
    async write(updateTime) {
      const precondition = `currentDocument.updateTime=${encodeURIComponent(updateTime)}`;
      const body = JSON.stringify({ fields });
      const response = await httpsRequest({
        hostname: BASE,
        path: `${dbPath(`${collection}/${docId}`)}?${maskParams}&${precondition}`,
        method: "PATCH",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      }, body);
      const doc = JSON.parse(response);
      if (!doc.error) return true;

      const code = doc.error?.code ?? 0;
      if (code === 409 || doc.error?.status === "ABORTED" || doc.error?.status === "FAILED_PRECONDITION") {
        return false;
      }
      throw new Error(JSON.stringify(doc.error));
    },
  });
}

export async function fsDelete(collection: string, docId: string): Promise<void> {
  const token = await getAccessToken();
  const response = await httpsRequest({
    hostname: BASE,
    path: dbPath(`${collection}/${docId}`),
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response || response.trim() === "") {
    return;
  }

  try {
    const parsed = JSON.parse(response);
    if (parsed.error) {
      throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    }
  } catch (error: any) {
    if (error.message?.includes("Unexpected token") || error.message?.includes("JSON")) {
      return;
    }
    throw error;
  }
}
