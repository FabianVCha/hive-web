import assert from "node:assert/strict";
import type { ExecArgs } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { HiveJournal } from "../modules/hive-integration/journal";

const scope = { source: "test-source", project_id: "test-project" };
const body = '{"version":1}';
const changed = '{"version":2}';

export default async function testHivePersistence({ container }: ExecArgs) {
  if (!process.env.DATABASE_URL || new URL(process.env.DATABASE_URL).pathname !== "/hive_persistence_test") {
    throw new Error("A disposable hive_persistence_test database is required");
  }
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const journal = new HiveJournal(db);
  if (process.env.HIVE_TEST_RESTART === "1") {
    assert.deepEqual(await journal.recordEvent(scope, "event", "inbound", body), { outcome: "replayed", status: "pending" });
    assert.deepEqual(await journal.recordCommand(scope, "command", body), { outcome: "replayed", status: "pending" });
    return;
  }

  for (const kind of ["event", "command"] as const) {
    const record = (j: HiveJournal, payload: string) => kind === "event"
      ? j.recordEvent(scope, kind, "inbound", payload)
      : j.recordCommand(scope, kind, payload);
    const connections = new Set<number>();
    let release!: () => void;
    const together = new Promise<void>(resolve => { release = resolve; });
    const worker = () => db.transaction(async tx => {
      const { rows } = await tx.raw("select pg_backend_pid() as pid");
      connections.add(rows[0].pid);
      if (connections.size === 2) release();
      await together;
      return record(new HiveJournal(tx), body);
    });
    const outcomes = await Promise.all([worker(), worker()]);
    assert.equal(connections.size, 2);
    assert.deepEqual(outcomes.map(r => r.outcome).sort(), ["accepted", "replayed"]);
    assert.deepEqual(await record(journal, changed), { outcome: "conflict" });
  }

  assert.deepEqual(await journal.recordEvent(scope, "event", "outbound", body), { outcome: "conflict" });
  assert.equal((await journal.recordEvent({ ...scope, project_id: "other-test-project" }, "event", "inbound", body)).outcome, "accepted");
  await assert.rejects(db.transaction(async tx => {
    await new HiveJournal(tx).recordEvent(scope, "rollback", "outbound", body);
    throw new Error("rolled back");
  }), /rolled back/);
  assert.equal((await journal.recordEvent(scope, "rollback", "outbound", changed)).outcome, "accepted");
  await assert.rejects(journal.recordCommand(scope, "bad-body", "[]"), /Invalid Hive journal body/);

  const unique = { code: "23505" };
  const order = { ...scope, external_order_id: "order", medusa_order_id: "medusa-order" };
  const line = { ...scope, external_order_id: "order", external_line_id: "line", medusa_line_id: "medusa-line" };
  const link = { ...scope, hive_product_id: "product", sku: "SKU-1", medusa_variant_id: "variant",
    inventory_item_id: "item", location_id: "location", sales_channel_id: "channel" };
  await db("hive_order_link").insert(order);
  await assert.rejects(db("hive_order_link").insert({ ...order, medusa_order_id: "different-order" }), unique);
  await db("hive_order_line_link").insert(line);
  await assert.rejects(db("hive_order_line_link").insert({ ...line, medusa_line_id: "different-line" }), unique);
  await assert.rejects(db("hive_order_line_link").insert({ ...line, external_order_id: "missing" }), { code: "23503" });
  await db("hive_inventory_link").insert(link);
  await assert.rejects(db("hive_inventory_link").insert({ ...link, project_id: "different-project" }), unique);
  await assert.rejects(db("hive_inventory_link").insert({
    ...link, hive_product_id: "second-product", medusa_variant_id: "second-variant", inventory_item_id: "second-item",
  }), unique);
  await db("hive_inventory_link").insert({ ...link, location_id: "second-location" });
  const version = { ...scope, aggregate_type: "inventory", aggregate_key: '["item","location"]', version: 0 };
  await assert.rejects(db("hive_aggregate_version").insert({ ...version, version: -1 }), { code: "23514" });
  await db("hive_aggregate_version").insert(version);
  await assert.rejects(db("hive_aggregate_version").insert({ ...version, version: 1 }), unique);
}
