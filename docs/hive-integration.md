# Hive integration: offline persistence

This slice adds local Medusa persistence only. It opens no routes, starts no
worker, connects to no Hive instance, and cannot change orders or stock.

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
receipts. No integration environment variables or production URLs are introduced
by this slice.
