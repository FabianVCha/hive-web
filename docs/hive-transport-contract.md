# Proposed Hive–Medusa command and receipt contract (v1)

**Not implemented in Hive or activated.** The reviewed Hive artifacts are
drafts. An operator must confirm whether the installation can implement the
operations below or needs a separately approved server-side extension.
Operation names in this document are not API paths. This change adds no
transport, URLs, secrets, database migrations, or deployment configuration.

## Required capabilities and ownership

| Proposed operation | Provider and required behavior |
| --- | --- |
| `enqueueCommand` | Hive validates an explicit operator action and atomically records the authorized operation and immutable queued command. |
| `readCommands` | Hive returns ordered immutable pages from committed commands to the Medusa worker. |
| `recordCommandReceipt` / `readCommandReceipt` | Hive persists an authenticated Medusa receipt, and returns the same receipt on retry or lookup by command identity. Medusa persists its authoritative outcome before reporting it. |
| `submitEvent` / `readEventReceipt` | Hive authenticates Medusa, atomically deduplicates and persists the inbound event, and exposes its durable receipt by event identity. |

The Medusa worker initiates **all** connections over HTTPS. No incoming
connection to the VPS is required. Bind the authenticated service identity to
the operation and allowed `(source, project_id)`; fields in the body do not
grant scope. Hive must independently enforce operator permissions before
enqueue. `actor_id` is an opaque audit reference, not authentication. The
mechanism, credential rotation, rate limits and sandbox origin must be
confirmed with the operator. Never use auth material in bodies or logs.

**Stock authority is pending owner approval.** This design recommends Medusa
as the only transactional authority and Hive as the operator panel and
projection. Do not enable stock-changing or reservation-dependent commands
until the owner decides. If Hive must own stock, revise this design and prove
transactional reservation there first. Hive projections cannot generate
commands. Persist immutable input bytes and
their SHA-256 hash under real unique constraints on `(source, project_id,
command_id)` or `(source, project_id, event_id)`. Same ID and exact same bytes
returns the recorded state; another body under that ID is a logical `409`,
never a new effect. For v1, retries must not reserialize the original body.
Reject unauthenticated or out-of-scope requests before persistence. Keep
payloads free of secrets, recipient details and internal catalog data.

## Create a command from an operator action

| Command | Explicit operator action |
| --- | --- |
| `catalog.upsert` | Save approved catalog fields. |
| `catalog.publish` | Confirm publish or withdraw. |
| `inventory.adjust` | Confirm a stock receipt or justified correction at a mapped location. |
| `order.cancel` | Confirm cancellation of an eligible order. |
| `order.fulfill` | Confirm dispatch of specified quantities at a mapped location. |

1. Hive authenticates the operator and authorizes the exact action, project
   and mapped target or location. It derives the actor and scope from the
   authenticated session and binds the reviewed aggregate version. A projection
   update, record save by a worker, or draft is not an authorized action.
2. Hive validates the command against approved fields and records an audit
   timestamp on the server (not a command body field). Validation and
   `record_origin: "REAL"` are not authorization.
3. In one durable transaction, Hive commits the authorized action and one
   immutable queue entry before acknowledging enqueue. A stable operator
   request ID is unique within scope: retrying the same action returns the
   same command ID, while another payload under that request ID conflicts.
   If the action and queue cannot be committed together, require a recoverable
   server-side operation and durable handoff; never expose an uncommitted
   command or claim an in-memory enqueue succeeded.

## Read commands and checkpoint safely

- Logical request: `{source, project_id, cursor, limit}`. `cursor` is an opaque
  string or `null` on initial read; `limit` is an integer from 1 to 100.
- Logical response: `{entries, next_cursor, has_more}`. Each element of
  `entries` is `{body}` where `body` is the original serialized UTF-8 JSON
  command as a string. `next_cursor` is the checkpoint after the last returned
  entry (the input cursor when empty); `has_more` is boolean. Never return an
  empty page with `has_more: true`. Cursors belong to a scope, not to a clock.
- The worker verifies scope and commits the page to its durable inbox before
  advancing the cursor. A replay is safe; an ID/body conflict or invalid page
  stops advancement and requires review. An expired cursor is an explicit
  error, not a reset to the head. Retention and recovery by bounded replay or
  versioned snapshot plus watermark must be agreed before activation.
- Persisting a page does not apply it. Apply in stream order **per aggregate**
  under a shared lock and compare against Medusa's persisted version and
  operation record. Unrelated aggregates can progress independently. A stale
  version or a gap goes to reconciliation; never overwrite a newer effect.
  Every relevant native Medusa change must advance the corresponding version
  as well; a command-only counter would miss changes from reservations or
  fulfillment. That version integration is not implemented here.

## Command JSON

Envelope fields are required; optional data fields are marked below. Unknown
fields are rejected. IDs are nonempty, at most 200 characters, without
surrounding whitespace. Every body is limited to 512 KiB. `expected_version` is
a safe integer that can be incremented; zero is reserved for creating a new
catalog entry. The initial agreed version of an existing aggregate is at
least one. `aggregate_id` must equal the stable target ID in `data`. The
internal aggregate is derived from the type and stable IDs (including location
for stock), not from a title or display number. The old draft accepts looser
values; the stricter v1 requirements here must also be enforced on the Hive producer.

```json
{
  "schema_version": 1,
  "source": "test-store",
  "project_id": "test-project",
  "command_id": "test-command-01",
  "actor_id": "test-operator",
  "type": "inventory.adjust",
  "aggregate_id": "test-item",
  "expected_version": 7,
  "record_origin": "REAL",
  "data": {
    "inventory_item_id": "test-item",
    "location_id": "test-location",
    "delta": 5,
    "reason": "receipt"
  }
}
```

| Command | Exact `data` fields | Required effect |
| --- | --- | --- |
| `catalog.upsert` | `product_id`, `sku`, `name`; optional `description` (plain text, max 10000), and optional pair `currency` (`COP`) + `price` (nonnegative decimal string, two digits after the dot, up to 15 before) | Update approved public fields on an explicit mapping; creation produces a draft. Omitted fields preserve existing values; no media mutations in v1. Preserve publication and inventory on edit. Reject ambiguous SKU; never infer identity or silently round. Transform Hive rich text only after its actual format is confirmed. |
| `catalog.publish` | `product_id`, `published` (boolean) | Publish or withdraw by explicit command after checking catalog readiness; never infer publication from a content edit. |
| `inventory.adjust` | `inventory_item_id`, `location_id`, `delta` (nonzero signed safe integer), `reason` (`receipt` or `correction`; receipt requires positive delta) | Apply a single movement to the exact mapped item and location. Resolve the SKU from the mapping, never from the command. Never accept an absolute stock snapshot. Reject an adjustment that would invalidate existing reservations. |
| `order.cancel` | `order_id`, `reason` (`customer_request` or `operator_decision`) | Cancel an eligible order and release outstanding reservations only. Reject already fulfilled or partially fulfilled orders for v1; returns and refunds are separate operations. |
| `order.fulfill` | `order_id`, `location_id`, `items` (1–200 unique `{line_id, quantity}` entries, each quantity a positive safe integer) | Consume only the specified reserved units once, at the mapped location. Reject lines outside the order or quantities above what is reserved and unfulfilled. |

Aggregate identities within a scope are `(catalog, product_id)` (the Hive product ID),
`(inventory, inventory_item_id, location_id)` and `(order, order_id)`.
Order and line IDs refer to persisted Medusa entities from the order event;
Hive must preserve their stable links. These are validation rules, not
implemented handlers. A business effect and its marker must commit together,
or use a recoverable operation with effect verification by stable operation ID
before retry. The local journal alone does not ensure that property.

## Receipts and timeout recovery

Command receipt fields: `schema_version` (`1`), `source`, `project_id`,
`command_id`, `status`, `receipt_revision` (positive safe integer),
`recorded_at` (UTC with milliseconds), `applied_version` (integer or `null`), `error_code`
(enum or `null`). Scope and command ID must exactly match the original.

| Status | `applied_version` | `error_code` |
| --- | --- | --- |
| `received` | `null` | `null` |
| `applied` | `expected_version + 1` | `null` |
| `rejected` | `null` | `unmapped_identity`, `invalid_state`, `version_conflict`, `insufficient_stock`, or `policy_denied` |

`received` means durable intake, not execution. Allow only `received` →
`applied` or `rejected`; terminal results cannot roll back to `received`.
Use increasing revisions and immutable content per revision. An older receipt
cannot overwrite a newer one. After a timeout, query the recorded receipt
before retrying the same serialized bytes. A temporary transport error leaves
the receipt pending; an ambiguous effect stays under review until verified.
Backoff with jitter; do not erase a pending message after retries run out.

For events, retain the supplied v1 `order.placed` and `inventory.level.updated`
envelopes and their `event_id`. The proposed event receipt has the same fields
as a command receipt except `event_id` replaces `command_id` and adds
`review_code` (`null` or `version_gap`). Event codes are distinct:

| Case | Logical result |
| --- | --- |
| Authorized receipt lookup for an unknown ID | `404 not_found`, no receipt; not a terminal rejection. An unauthorized lookup must not reveal existence. |
| Malformed, oversized, or unsupported event | Validation error before intake (`400 invalid_event` or `413 body_too_large`); no receipt is manufactured. Auth/scope errors also occur before intake. |
| Previously accepted ID with changed body | `409 identity_conflict`; do not replace the original message or receipt. |
| Valid event older than the applied version | Durable `rejected`, `error_code: stale_version`; no projection changes. |
| Different event ID reusing an already applied version | Durable `rejected`, `error_code: version_conflict`; no projection changes. |
| Valid event with a version gap | Durable `received`, `review_code: version_gap`; defer projection until the gap is reconciled. |
| Event cannot be applied due to identity or policy | Durable `rejected`, `error_code: unmapped_identity` or `policy_denied`. |
| Verified projection committed | Durable `applied` with `applied_version` equal to `aggregate_version`, and both codes `null`. |

On event rejection `applied_version` and `review_code` are `null`; on receipt
without projection `applied_version` and `error_code` are `null`. Repeated
IDs with the same bytes return the existing receipt before version comparison.

Mark delivery only after confirming the durable receipt; a trigger's `2xx`
or workflow completion by itself is not proof. A durable `received` receipt
confirms delivery, not projection; reconcile projection status separately until
`applied` or `rejected`. These events are projections:
receiving an order does not decrement stock or imply payment approval.

## Acceptance gates

- [ ] Owner approves the stock authority and reservation model.
- [ ] Operator verifies durable queues, authenticated receive/read operations,
  atomic uniqueness, authorization, retention and receipts in an isolated Hive installation.
- [ ] Medusa consumer and Hive implementation recover after restarts, duplicate
  delivery, timeout before acknowledgement, and old or missing versions.
- [ ] Sandbox proves actual business effects, visibility lag, and safe logging
  with no real customer data; approval precedes model changes or deployment.

Shared valid examples are in `apps/backend/tests/fixtures/hive-commands.json`.
The Medusa tests validate their shapes and receipt cases, not Hive execution.

```sh
node --test apps/backend/tests/hive-command-contract.test.mjs
```

## Medusa intake worker: sandbox handoff

`HiveCommandIntakeWorker` accepts a scoped `HiveCommandFeed` adapter; it is not
registered as a job. `tick()` reconciles outstanding intake receipts and reads
one page. `pollHiveCommands()` repeats with a configurable interval (default
5 seconds) and bounded retry backoff/jitter. A protocol conflict or expired
cursor stops the loop for review. The adapter must enforce HTTPS,
authentication, operation-specific timeouts, abort and response-size limits,
and map a cursor-expired response to `HiveIntakeBlocked("expired_cursor")`.

- Sandbox intake requests up to 10 entries per page, with up to 4 MiB of total
  command bytes and the existing 512 KiB per command limit. No Hive URL or token
  is inferred. Configure an adapter only against approved sandbox operations.
- PostgreSQL commits the scoped cursor, command journal and queued `received`
  receipt together. Two workers fetching the same checkpoint cannot both
  advance it. A conflicting body rolls back the whole page.
- The adapter's `readCommandReceipt` returns the original recorded receipt
  bytes or `null` only after an authoritative, scoped not-found response. A
  successful submission alone never clears the receipt; a matching read-back
  is required. Concurrent submissions of the same receipt must be idempotent
  at the receiver. No order, stock or catalog effect runs in this slice.

Run `bash scripts/run-hive-persistence-tests.sh` against disposable PostgreSQL to
exercise scope, pagination, concurrency, conflict rollback and a fresh Medusa
process after a simulated Hive acknowledgement timeout. The feed and remote
receipt responses are test doubles. Those checks are not a Hive sandbox run.

### Read an existing test-only event receipt

The native `GET /rest/medusaEvents` lookup was reported verified on a fictitious
record by scoped identity and by `idempotencyKey`, with an unmatched control
returning an empty collection. This evidence covers reading only. `fields`
did not narrow the returned data.

There is no separate Hive sandbox. Kyara performs authorized GET checks
against the isolated fictitious record on the actual installation and shares
sanitized evidence. Those checks are separate from ecommerce's local tests.

`readHiveTestEventReceipt` uses the verified digest filter with
`URLSearchParams`, a caller-supplied HTTPS origin and a read-only
Bearer credential. It does not follow redirects or log or return the native
record or `rawBody`. It verifies scope, the stored identity, version, exact
bytes and SHA-256, and only projects a `testOnly` `RECEIVED` receipt.
`APPLIED` and `REJECTED` are not enabled on this transport. Only a consistent
`200` JSON empty collection is treated as receipt not found; errors, HTML,
ambiguous results and mismatches fail closed.

Local verification (injected HTTP responses, no Hive request):

```sh
cd apps/backend
npm run build
node --test tests/hive-event-receipt-reader.test.mjs
```

The reader is not called automatically or wired to the outbox. Local tests
require no environment variables, local secrets, or real Hive origin. A direct
ecommerce GET would require a separately provisioned read-only credential and
approval to use the configured origin with the original fictitious event.
Neither is assumed here. This operation does not approve native writes,
validate webhook authentication, or prove persistence under concurrent writes.

### Authorized real readback diagnostic

Kyara can run the real ecommerce reader from a clean checkout of the
diagnostic commit, with backend dependencies already installed. It compiles
the reader and receipt validator from that checkout into a temporary directory
without starting Medusa. Supply local inputs to the process:

| Input | Value |
| --- | --- |
| `HIVE_RECEIPT_ORIGIN` | Confirmed HTTPS origin of the native API, without a path. |
| `HIVE_RECEIPT_READ_TOKEN` | Authorized read-only Bearer from Kyara's local secret; never pass it as a command argument. |
| `HIVE_RECEIPT_SOURCE`, `HIVE_RECEIPT_PROJECT_ID`, `HIVE_RECEIPT_EVENT_ID` | Exact scope and ID of the authorized fictitious event. |
| `HIVE_RECEIPT_BODY_FILE` | Private file (owner only) containing the exact original inner UTF-8 event bytes. Do not copy a pretty-printed or reserialized version. |
| `HIVE_RECEIPT_MISSING_EVENT_ID` | A different identifier known not to exist in the same scope. No event body is needed for this control. |

```sh
node apps/backend/scripts/diagnose-hive-event-receipt.mjs
```

The report contains the commit, HTTP statuses, receipt validation and agreement
checks, verified receipt state/revision, and negative result. No raw response,
event body, headers, input values or token are printed. A passing report
requires `validation: "passed"` with `RECEIVED` represented as `received`, and
`negative.result: "not_found"`; an HTTP error is never treated as missing.
Without the authorized original body and secret, stop rather than using a
simulated response as evidence of connectivity.
