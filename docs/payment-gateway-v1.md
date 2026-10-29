# VANTA payment-intent API

`POST /api/gateway/v1/payment-intents` is a server-to-server endpoint for the
registered `vanta` tenant. It does not create or modify BundleUp orders or
payments.

## Authentication

Configure `VANTA_GATEWAY_SHARED_SECRET` as a randomly generated secret of at
least 32 UTF-8 bytes. Requests use these headers:

- `Idempotency-Key`: UUID v4 scoped to the VANTA tenant.
- `X-Vanta-Timestamp`: Unix timestamp in whole seconds.
- `X-Vanta-Nonce`: 16-128 URL-safe characters, unique per signed request.
- `X-Vanta-Signature`: lowercase or uppercase hexadecimal HMAC-SHA256.

The signed canonical message is the following UTF-8 text, with LF separators
and no trailing newline:

```text
POST
/api/gateway/v1/payment-intents
<X-Vanta-Timestamp>
<X-Vanta-Nonce>
<Idempotency-Key>
<lowercase hex SHA-256 digest of the exact raw request body>
```

The signature is `hex(HMAC-SHA256(secret, canonical_message))`. The
Idempotency-Key is included in the canonical message so it cannot be changed
independently of the signature. Timestamps more than five minutes from the
gateway clock are rejected. A nonce is reserved durably before payment
initialization; reusing it is rejected. Nonce records are retained permanently
in this stage. A later retention policy may expire them only after the
signature acceptance window.

## Request

```json
{
  "order_id": "VNT-ABC123",
  "amount_minor": 1250,
  "currency": "GHS",
  "customer_email": "customer@example.com",
  "return_url": "https://vanta.example/payments/callback"
}
```

`amount_minor` must be a positive safe-integer number of pesewas. VANTA must
derive the amount and customer email on its server from its own payable order
and account; browser-provided values are not an acceptable source. This
endpoint authenticates VANTA and persists the signed terms, but does not query
VANTA's database to verify them. Only exact HTTPS URLs listed in the
comma-separated `VANTA_GATEWAY_RETURN_URLS` deployment setting are accepted.
Unknown request fields are rejected.

## Idempotency and persistence

Firestore collection `gateway_payment_intents` stores one document per
tenant-scoped idempotency key. Its document ID is a SHA-256 digest of the fixed
tenant ID and key; the Paystack reference is deterministically derived from
that document ID. The document stores the tenant, tenant order ID, minor-unit
amount, currency, key hash, normalized request fingerprint, reference, state
and timestamps, plus the authorization URL after successful initialization.
The idempotency key itself is not persisted.

Creation uses Firestore's `currentDocument.exists=false` precondition. Only the
request that creates the intent may call Paystack. Concurrent requests read
the same document: same-key/same-fingerprint requests receive the existing
initialized result or a conflict while initialization is unresolved; a
same-key/different-fingerprint request receives HTTP 409.

`gateway_request_nonces` stores create-only documents keyed by a hash of the
tenant and nonce. Firestore errors are not interpreted as duplicate records.
The endpoint uses the existing Paystack initialization helper, which sends
GHS and retains normal TLS certificate validation.

## Responses and recovery

Successful initialization returns `intent_id`, `reference`,
`authorization_url`, `status: "initialized"` and `idempotent`.
An unresolved initialization returns HTTP 409 on a retry, or HTTP 502 for the
request that encountered the provider/storage error, with the stable intent
and reference where available. The intent is left `INITIALIZING` or changed
to `INITIALIZATION_UNKNOWN`; neither state is automatically initialized again.

The initialization response must contain the exact requested `reference`, a
non-empty `access_code`, and an HTTPS `authorization_url` whose host is exactly
`checkout.paystack.com` (without URL credentials or a fragment) before the
intent is marked `INITIALIZED`. A malformed response or mismatched reference
leaves the intent unresolved and does not return or persist a usable checkout
URL. Delayed initialization responses update only an intent still in
`INITIALIZING`.

The current Paystack helper does not distinguish a definitive provider
rejection from a transport timeout. Therefore all initialization exceptions
are conservatively treated as unknown outcomes and require reconciliation.

## Reconciliation

`POST /api/gateway/v1/payment-intents/reconcile` is a server-to-server,
tenant-authenticated operation. It uses the same request authentication
headers, timestamp/nonce rules, canonical format and shared secret as
initialization. Its canonical path is
`/api/gateway/v1/payment-intents/reconcile`; the signed message includes this
path, timestamp, nonce, `Idempotency-Key`, and lowercase SHA-256 digest of the
exact raw request body, with LF separators and no trailing newline. The
`Idempotency-Key` is the original VANTA payment UUID used for initialization.
Every reconciliation call uses a fresh nonce. The body is limited to 1024
bytes:

```json
{
  "tenant_id": "vanta",
  "payment_id": "<VANTA payment UUID v4>",
  "order_reference": "VNT-ABC123",
  "amount_minor": 1250,
  "currency": "GHS",
  "intent_id": "<optional 64 lowercase hexadecimal characters>"
}
```

The request must have a UUID v4 `Idempotency-Key` equal, ignoring letter case,
to `payment_id`. The tenant is fixed to `vanta`; a different body tenant is
rejected. Unknown fields and invalid amount/currency/order/ID values are
rejected. The signed request fields are compared with the stored intent:
tenant, hashed payment idempotency key, original order reference, integer
minor-unit amount and currency. If `intent_id` is present it must equal the
intent derived from the payment UUID.

The intent is located by deriving the same tenant-scoped Firestore document ID
used at initialization:
`gatewayDocumentId("idempotency:" + lowercase(payment_id))`. Initialization
uses Firestore create-only semantics on that ID, so concurrent requests for a
payment UUID converge on one intent; no lookup index or migration is needed.
The persisted idempotency-key hash and all immutable terms are checked before
Paystack is queried. No reference prefix or client-supplied intent ID selects
the intent.

### Signed response envelope

All accepted, authenticated requests that reach reconciliation return HTTP
200 with this envelope:

```json
{
  "payload": "<base64url of exact UTF-8 payload bytes>",
  "signature": "<base64url Ed25519 signature>"
}
```

The decoded payload is JSON serialized by BundleUp in this property order:
`version`, `key_id`, `tenant_id`, `payment_id`, `order_reference`, `intent_id`,
`request_nonce`, `issued_at`, `outcome`, followed by any outcome-specific
properties (`reason`, `provider`, `reference`, `amount_minor`, `currency`,
`provider_status`, `verified_at`, `transaction_id`). Properties not applicable
to an outcome are omitted. The signature covers the exact decoded payload
bytes, not a client-side reserialization:

```text
signature = Ed25519.Sign(private_key, payload_bytes)
```

The signature and payload use unpadded base64url encoding. `version` is `1`;
`key_id` identifies the active signing key and is itself signed. `issued_at`
is a UTC ISO-8601 timestamp with millisecond precision. Clients must reject
timestamps more than 300 seconds old or in the future, including malformed or
non-canonical timestamps. Exactly 300 seconds of skew is accepted.

Configure the private key as the base64 encoding of an Ed25519 PKCS#8 DER
private key in `VANTA_GATEWAY_EVIDENCE_SIGNING_KEY_BASE64`, and set
`VANTA_GATEWAY_EVIDENCE_KEY_ID` to a 1–64 character identifier containing
letters, digits, `.`, `_`, or `-`. Startup/request validation rejects invalid
encoding, non-PKCS#8 or non-Ed25519 keys, and invalid key IDs. Private key
material is never returned or logged. Generate and provision the corresponding
Ed25519 SPKI public key to VANTA through a separate trusted configuration
channel; there is no public-key endpoint.

For rotation, provision the new public key and key ID to VANTA while retaining
the old trusted key, then switch BundleUp's active key ID/private key. VANTA
must trust both IDs during overlap and select the verification key only by the
signed `key_id`. Retire the old key only after deployments have converged and
the 300-second response freshness window has elapsed. BundleUp signs with one
active key at a time; it does not publish keys or sign responses with multiple
keys.

VANTA must require the signed `request_nonce` to exactly match the fresh nonce
it sent, verify the signature over the original payload bytes, check timestamp
freshness and all request/payment terms, and consume the nonce once locally.
The request nonce is persisted create-only by BundleUp; a reused request is
rejected before lookup. A signed response replayed for a previous request
fails the new nonce comparison, and VANTA must reject reuse of an already
consumed response nonce. Request signing alone does not authenticate this
response.

### Payload schemas and outcomes

Every signed payload includes the common fields:

```json
{
  "version": 1,
  "key_id": "evidence-2026-01",
  "tenant_id": "vanta",
  "payment_id": "<VANTA payment UUID>",
  "order_reference": "VNT-ABC123",
  "intent_id": "<64 lowercase hexadecimal characters or null>",
  "request_nonce": "<nonce from this request>",
  "issued_at": "2026-10-26T12:00:00.000Z",
  "outcome": "payment_verified"
}
```

For `payment_verified`, the signed payload also contains:

```json
{
  "provider": "paystack",
  "reference": "<exact persisted Paystack reference>",
  "amount_minor": 1250,
  "currency": "GHS",
  "provider_status": "success",
  "verified_at": "2026-10-26T12:00:00.000Z",
  "transaction_id": "991"
}
```

`transaction_id` is `null` when Paystack does not return a valid transaction
ID. The verified outcome is emitted only after the exact provider reference,
integer amount and currency match the durable intent, Paystack reports
`success`, and evidence has been durably persisted or confirmed by a reload.
When evidence was already persisted, the response is built from that durable
evidence. BundleUp never settles a VANTA order or performs VANTA fulfillment.

Outcome meanings:

| Outcome | Meaning and safe handling |
|---|---|
| `initialized` | The durable intent is `INITIALIZED` and Paystack reports `ongoing` for the exact reference and terms. It is not payment proof. |
| `pending` | Paystack verification reports `pending` for the exact reference and terms. It is not payment proof; reconciliation may be retried. |
| `payment_verified` | Exact successful provider evidence is durably stored and returned. This is evidence only, not settlement or fulfillment. |
| `failed` | Paystack verification reports `failed` for the exact reference and terms. This is the provider-observed status of this verification, not permission to create another payment or proof that no later provider state can change. Reconcile again before any terminal business decision. |
| `unresolved` | Identity mismatch, invalid stored evidence, provider timeout/error, malformed or mismatched response, unknown provider status, unavailable persistence, or an ambiguous write. Do not settle or reinitialize. |
| `not_found` | No document exists at the deterministic intent ID at lookup time. It does not prove an earlier initialization cannot still complete. Retry reconciliation with a fresh nonce; do not initialize another charge. |

The signed payload can include a safe `reason` code for `unresolved` or
`not_found`; it never contains a checkout URL, access code, private key, or
internal intent document.

### Verification and recovery

Reconciliation calls Paystack verification with only the reference from the
validated durable intent; it never calls Paystack initialization. Only
`success`, exact reference, safe-integer amount equal to `amountMinor`, and
matching currency can conditionally transition an eligible intent to
`PAYMENT_VERIFIED`. An optional provider transaction ID is persisted when
valid.

Pending and failed results are signed as provider-observed states only when
the provider returned the exact reference, amount and currency. They do not
mutate the durable intent or authorize VANTA to release the payment attempt.
Unknown statuses, missing terms, malformed responses, verification failures,
and timeouts remain `unresolved`. The Paystack helper does not distinguish a
missing transaction from transport/provider errors; neither case is treated
as proof that initialization failed.

If the conditional evidence write throws, BundleUp reloads the durable intent.
It returns `payment_verified` only if the exact identity and valid evidence
are present after reload; otherwise it returns signed `unresolved`. A
conditional conflict likewise returns success only when the latest persisted
evidence validates. Already-verified evidence is never overwritten or
downgraded. Repeated reconciliation returns that evidence without another
provider lookup.

If the initialization response was lost, VANTA can reconcile using the same
payment UUID/idempotency key and original order/amount/currency, even when it
does not know the intent ID. A missing intent remains `not_found` and must
not trigger a second initialization; retry with a new nonce. This provides
intent-level idempotency, not event-level idempotency or exactly-once webhook
processing. Webhook event delivery can cause repeated provider verification;
durable intent state protects the evidence result.

## Paystack webhook handling

The existing `POST /api/payments/webhook` endpoint validates the Paystack
HMAC-SHA512 signature against the exact raw request body before parsing or
looking up either a gateway intent or a BundleUp order. It first performs an
exact `paystackReference` lookup in `gateway_payment_intents`. A single result
is accepted only when its Firestore document identity, fixed `vanta` tenant,
deterministic reference, order identity, amount and `GHS` currency are
consistent. Ambiguous lookup results or inconsistent records fail closed and
do not fall through to BundleUp order processing. If there is no exact gateway
intent match, the existing BundleUp order lookup and webhook behavior run.

For a gateway `charge.success`, the endpoint calls Paystack's reference-only
verification helper with the persisted reference. It records
`PAYMENT_VERIFIED` evidence only after provider status, exact reference,
safe-integer amount and currency match the durable intent, using a conditional
Firestore update. A duplicate event for an already verified intent is
acknowledged idempotently only when the persisted evidence validates. Failed
gateway events and provider pending, missing, malformed, mismatched or
unavailable verification outcomes remain unresolved and return a non-success
HTTP response. A failed or delayed event cannot downgrade verified evidence.
The webhook response contains no checkout URL or intent details.

This path records payment evidence only. It does not settle a VANTA order,
update a wallet, send a VANTA callback, or trigger fulfillment. VANTA remains
responsible for its own settlement and fulfillment. The BundleUp webhook's
existing order processing and DataMart fulfillment remain separate.

Idempotency is intent-level, not event-level: the durable intent state and
conditional update prevent repeated successful handling from replacing valid
evidence, but this implementation does not persist Paystack event IDs in a
separate event ledger and does not guarantee exactly-once event processing.
Transient or ambiguous persistence outcomes are not acknowledged as
successful unless a reload establishes valid durable evidence. Paystack or
caller retries may therefore repeat provider verification; reconciliation
remains available for unresolved intents. No VANTA settlement or automated
gateway retry/reconciliation scheduler is provided.
