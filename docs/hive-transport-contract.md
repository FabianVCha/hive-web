# Proposed Hive–Medusa command and receipt contract (v1)

**Not implemented in Hive or activated.** The reviewed Hive artifacts are
drafts. An operator must confirm whether the installation can implement the
operations below or needs a separately approved server-side extension.
Operation names in this document are not API paths. This change adds no
transport, URLs, secrets, database migrations, or deployment configuration.

## Required capabilities and ownership

| Proposed operation | Provider and required behavior |
| --- | --- |
| `readCommands` | Hive durably enqueues authorized operator commands and returns ordered immutable pages to the Medusa worker. |
| `recordCommandReceipt` / `readCommandReceipt` | Hive persists an authenticated Medusa receipt, and returns the same receipt on retry or lookup by command identity. Medusa persists its authoritative outcome before reporting it. |
| `submitEvent` / `readEventReceipt` | Hive authenticates Medusa, atomically deduplicates and persists the inbound event, and exposes its durable receipt by event identity. |

The Medusa worker initiates **all** connections over HTTPS. No incoming
connection to the VPS is required. Bind the authenticated service identity to
the operation and allowed `(source, project_id)`; fields in the body do not
grant scope. Hive must independently enforce operator permissions before
enqueue. `actor_id` is an opaque audit reference, not authentication. The
mechanism, credential rotation, rate limits and sandbox origin must be
confirmed with the operator. Never use auth material in bodies or logs.

Medusa is the transactional authority for inventory and reservations. Hive
projections cannot generate new commands. Persist immutable input bytes and
their SHA-256 hash under real unique constraints on `(source, project_id,
command_id)` or `(source, project_id, event_id)`. Same ID and exact same bytes
returns the recorded state; another body under that ID is a logical `409`,
never a new effect. For v1, retries must not reserialize the original body.
Reject unauthenticated or out-of-scope requests before persistence. Keep
payloads free of secrets, recipient details and internal catalog data.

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

Every field shown is required; unknown fields are rejected. IDs are nonempty,
at most 200 characters, without surrounding whitespace. Timestamps use UTC
with milliseconds. Every body is limited to 512 KiB. `expected_version` is
a safe integer that can be incremented; zero is reserved for creating a new
catalog entry. The initial agreed version of an existing aggregate is at
least one. The aggregate is derived from `type` and the stable IDs in `data`,
not a client-supplied title or display number.

```json
{
  "schema_version": 1,
  "source": "test-store",
  "project_id": "test-project",
  "command_id": "test-command-01",
  "actor_id": "test-operator",
  "issued_at": "2026-12-14T12:00:00.000Z",
  "type": "inventory.adjust",
  "expected_version": 7,
  "data": {
    "inventory_item_id": "test-item",
    "location_id": "test-location",
    "sku": "TEST-01",
    "delta": 5,
    "reason": "receipt"
  }
}
```

| Command | Exact `data` fields | Required effect |
| --- | --- | --- |
| `catalog.upsert` | `hive_product_id`, `sku`, `name`, `description_text` (string or `null`, max 5000), `image_asset_ids` (0–12 distinct approved ID tokens, not URLs), `currency` (`COP`), `price` (nonnegative decimal string, two digits after the dot, up to 15 before) | Update approved public fields on an explicit mapping; creation produces a draft. Preserve publication and inventory on edit. Reject ambiguous SKU or an unapproved asset; do not infer identity or silently round. Transform Hive rich text only after its actual format is confirmed. |
| `catalog.publish` | `hive_product_id`, `published` (boolean) | Publish or withdraw by explicit command after checking catalog readiness; never infer publication from a content edit. |
| `inventory.adjust` | `inventory_item_id`, `location_id`, `sku`, `delta` (nonzero signed safe integer), `reason` (`receipt` or `correction`; receipt requires positive delta) | Apply a single movement to the exact mapped item and location. Never accept an absolute stock snapshot. Reject an adjustment that would invalidate existing reservations. |
| `order.cancel` | `order_id`, `reason` (`customer_request` or `operator_decision`) | Cancel an eligible order and release outstanding reservations only. Reject already fulfilled or partially fulfilled orders for v1; returns and refunds are separate operations. |
| `order.fulfill` | `order_id`, `location_id`, `lines` (1–200 unique `{line_id, quantity}` entries, each quantity a positive safe integer) | Consume only the specified reserved units once, at the mapped location. Reject lines outside the order or quantities above what is reserved and unfulfilled. |

Aggregate identities within a scope are `(catalog, hive_product_id)`,
`(inventory, inventory_item_id, location_id)` and `(order, order_id)`.
Order and line IDs refer to persisted Medusa entities from the order event;
Hive must preserve their stable links. These are validation rules, not
implemented handlers. A business effect and its marker must commit together,
or use a recoverable operation with effect verification by stable operation ID
before retry. The local journal alone does not ensure that property.

## Receipts and timeout recovery

Command receipt fields: `schema_version` (`1`), `source`, `project_id`,
`command_id`, `status`, `receipt_revision` (positive safe integer),
`recorded_at` (UTC), `applied_version` (integer or `null`), `error_code`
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
as a command receipt except `event_id` replaces `command_id`, and
`applied_version` must equal the event's `aggregate_version` when applied.
Mark delivery only after confirming the durable receipt; a trigger's `2xx`
or workflow completion by itself is not proof. A durable `received` receipt
confirms delivery, not projection; reconcile projection status separately until
`applied` or `rejected`. These events are projections:
receiving an order does not decrement stock or imply payment approval.

## Acceptance gates

- [ ] Operator verifies durable queues, authenticated receive/read operations,
  atomic uniqueness, authorization, retention and receipts in an isolated Hive installation.
- [ ] Medusa consumer and Hive implementation recover after restarts, duplicate
  delivery, timeout before acknowledgement, and old or missing versions.
- [ ] Sandbox proves actual business effects, visibility lag, and safe logging
  with no real customer data; approval precedes model changes or deployment.

Local validation only:

```sh
node --test apps/backend/tests/hive-command-contract.test.mjs
```
