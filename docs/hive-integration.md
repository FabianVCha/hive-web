# Hive integration: offline persistence

This slice adds local Medusa persistence only. It opens no routes, starts no
worker, connects to no Hive instance, and cannot change orders or stock.

The [proposed v1 transport contract](hive-transport-contract.md) defines the
capabilities Hive must supply before a worker can connect.

## Run the checks

After installing the backend dependencies, run from the repository root:

```sh
bash scripts/run-hive-persistence-tests.sh
```

The runner uses a disposable PostgreSQL container and one-time credentials.
It runs Medusa migrations, checks concurrent database sessions and scoped keys,
then reads the same journal from a fresh Medusa process. There is no HTTP or Hive
test endpoint in this slice.

## Persistence contract

- Events use `(source, project_id, event_id)` across both directions. Commands
  use `(source, project_id, command_id)`. A duplicate with identical bytes and
  direction returns its existing status; a mismatch returns a logical conflict
  (future HTTP mapping: `409`). A `pending` entry is **not** a completed effect.
- Pass only validated event or command bodies from the authorized project scope.
  The journal preserves the exact serialized body for retries. Do not pass
  authorization headers, personal data, or secrets. The journal is not an
  authenticator and does not validate the domain contract.
- Identity links are scoped by source and project. A Medusa variant or inventory
  item cannot have two owners at the same stock location. There are no inferred
  links based on handles or titles.
- A caller may pass its own PostgreSQL `READ COMMITTED` transaction to record an
  entry atomically with local writes. This does not imply that a separate
  Medusa workflow or a network call shares that transaction.

## Rollback and activation

The migration creates six integration-only tables. Roll back the migration
only while all six tables are empty; its down migration refuses nonempty tables.
Once records exist, stop consumers and preserve the journal and mappings.

Before activation, implement and verify the stock transition against explicitly
approved region, sales channel, location and opening stock. An authorized Hive
operator must verify an authenticated receiver, a durable command feed and
receipts. Offline persistence alone needs no integration environment variables
or production URLs.

## Prepare mapped stock without resetting it

This is a maintenance operation, not a checkout or a stock adjustment.
For one approved SKU, provision the Medusa inventory item, its single-unit
variant link, channel/location links, and opening level using normal Medusa
operations. Record the persistent Hive mapping separately after verifying those
IDs. The command does not create mappings or levels. Never run the generic seed
to configure stock in an existing environment.

Preview the operation first using a private JSON file containing `source`,
`project_id`, `sku`, `location_id`, `sales_channel_id`, `region_id` and integer
`expected_stocked`. Use the explicitly confirmed project, COP/Colombia region,
Colombian location and opening count; do not commit the file.

```sh
cd apps/backend
HIVE_STOCK_PLAN_FILE=/path/to/reviewed-plan.json npx medusa exec ./src/scripts/prepare-hive-stock.ts
```

Only after operator approval, in a maintenance window with catalog edits paused,
configure `HIVE_STOCK_POSTGRES_LOCKING=1` on **every** Medusa process sharing
this stock and provision the PostgreSQL locking table with the normal schema
migration procedure. Rerun the same command with `HIVE_STOCK_MODE=apply` on a
process using that provider. It takes the same inventory-item lock as native
reservations, verifies the plan again, and changes only the variant flags.
Neither publication nor existing stock or reservations is changed. A rerun
returns `unchanged` if the flags already match. No task runs automatically.

The legacy file importer requires `CATALOG_IMPORT_SALES_CHANNEL_ID`. It refuses
to run on a database with any Hive inventory mappings so that it cannot fork
catalog ownership or recreate a mapped SKU under a different handle. This
intentionally trades partial imports for an explicit handover; do not run it
while provisioning mappings. Before handover it preflights existing SKUs,
handles and channel links before writing anything. Reconcile mismatches rather
than silently renaming or duplicating variants.

The disposable runner also tests preview, drift rejection, flags and method
idempotency. Two independent Medusa processes then run the native reservation
step against one available unit; one succeeds and the other is rejected. The
test releases the reservation and verifies the resulting level. This is not
an end-to-end checkout, fulfillment or return test.

To roll back, stop invoking the command and keep distributed locking while any
process can reserve stock. Do not automatically disable tracking on a migrated
variant: review live commitments and links before any operator-led reversal.
