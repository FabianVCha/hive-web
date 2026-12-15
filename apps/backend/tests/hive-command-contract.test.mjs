import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHiveCommand, parseHiveCommandReceipt, parseHiveEventReceipt } from "../src/modules/hive-integration/command-contract.ts";

const { scope, envelope, cases } = JSON.parse(readFileSync(new URL("./fixtures/hive-commands.json", import.meta.url), "utf8"));
const date = "2026-12-14T12:00:00.000Z";
const command = (type, data = cases[type].data, fields = {}) => JSON.stringify({
  ...envelope, ...scope, command_id: "test-command", type, aggregate_id: cases[type].aggregate_id, data, ...fields,
});
const parse = body => parseHiveCommand(body, scope);

for (const [type, { aggregate }] of Object.entries(cases)) {
  test(`${type} is scoped and preserves the serialized body`, () => {
    const body = ` ${command(type)}\n`;
    assert.deepEqual(parse(body), { command_id: "test-command", type, expected_version: 7, aggregate, body });
  });
}

test("only a new catalog upsert may use version zero", () => {
  assert.equal(parse(command("catalog.upsert", undefined, { expected_version: 0 })).expected_version, 0);
  assert.throws(() => parse(command("catalog.publish", undefined, { expected_version: 0 })), /expected_version/);
});

test("scope, identity, origin, versions and request size fail closed", () => {
  for (const override of [
    { source: "foreign" }, { project_id: "foreign" }, { schema_version: 2 }, { command_id: " " },
    { expected_version: Number.MAX_SAFE_INTEGER }, { type: "order.refund" }, { record_origin: "MOCK" },
    { aggregate_id: "another-order" }, { claimed_admin: true }, { issued_at: date },
  ]) assert.throws(() => parse(command("order.cancel", undefined, override)), /Invalid Hive contract/);
  assert.throws(() => parse(" ".repeat(512 * 1024 + 1)), /body/);
});

test("catalog edits accept omitted optional fields and reject ambiguous or private data", () => {
  const { data } = cases["catalog.upsert"];
  assert.doesNotThrow(() => parse(command("catalog.upsert", { product_id: "product", sku: "SKU-1", name: "Example" })));
  for (const patch of [{ price: 100 }, { price: "100.001" }, { currency: "USD" }, { is_published: true },
    { private_notes: "example" }, { image_asset_ids: ["media"] }, { description: null }, { currency: undefined }]) {
    assert.throws(() => parse(command("catalog.upsert", { ...data, ...patch })), /Invalid Hive contract/);
  }
});

test("inventory accepts a negative correction but not a snapshot, zero, or negative receipt", () => {
  const { data } = cases["inventory.adjust"];
  assert.doesNotThrow(() => parse(command("inventory.adjust", { ...data, delta: -2, reason: "correction" })));
  for (const patch of [{ delta: 0 }, { delta: 0.5 }, { delta: -2 }, { stocked_quantity: 50 }]) {
    assert.throws(() => parse(command("inventory.adjust", { ...data, ...patch })), /Invalid Hive contract/);
  }
});

test("partial fulfillment requires positive quantities and unique line IDs", () => {
  const { data } = cases["order.fulfill"];
  for (const items of [[], [{ line_id: "line", quantity: 0 }], [...data.items, ...data.items]]) {
    assert.throws(() => parse(command("order.fulfill", { ...data, items })), /Invalid Hive contract/);
  }
});

test("the previous Medusa wire aliases are not accepted as a second format", () => {
  const oldPublish = { hive_product_id: "product", published: true };
  const oldFulfill = { order_id: "order", location_id: "location", lines: cases["order.fulfill"].data.items };
  assert.throws(() => parse(command("catalog.publish", oldPublish)), /Invalid Hive contract/);
  assert.throws(() => parse(command("order.fulfill", oldFulfill)), /Invalid Hive contract/);
});

test("event receipts distinguish version gaps, stale events, conflicts and verified application", () => {
  const event = { event_id: "event", aggregate_version: 9 };
  const receipt = { schema_version: 1, ...scope, event_id: event.event_id, receipt_revision: 1,
    recorded_at: date, status: "received", applied_version: null, error_code: null, review_code: null };
  const read = fields => parseHiveEventReceipt(JSON.stringify({ ...receipt, ...fields }), scope, event);
  assert.equal(read({ review_code: "version_gap" }).status, "received");
  for (const error_code of ["stale_version", "version_conflict", "unmapped_identity", "policy_denied"]) {
    assert.equal(read({ status: "rejected", error_code }).status, "rejected");
  }
  assert.equal(read({ status: "applied", applied_version: 9 }).status, "applied");
  for (const patch of [{ event_id: "another" }, { status: "not_found" }, { status: "rejected", error_code: "invalid_event" },
    { status: "rejected", error_code: "insufficient_stock" }, { status: "applied", applied_version: 8 },
    { status: "applied", applied_version: 9, review_code: "version_gap" }, { recorded_at: "2026-02-30T12:00:00.000Z" }]) {
    assert.throws(() => read(patch), /Invalid Hive contract/);
  }
});

test("command receipt distinguishes intake, verified application, and rejection", () => {
  const reference = parse(command("inventory.adjust"));
  const receipt = { schema_version: 1, ...scope, command_id: reference.command_id, receipt_revision: 1,
    recorded_at: date, status: "received", applied_version: null, error_code: null };
  const read = fields => parseHiveCommandReceipt(JSON.stringify({ ...receipt, ...fields }), scope, reference);
  assert.equal(read({}).status, "received");
  assert.equal(read({ status: "applied", receipt_revision: 2, applied_version: 8 }).status, "applied");
  assert.equal(read({ status: "rejected", receipt_revision: 2, error_code: "version_conflict" }).status, "rejected");
  for (const patch of [{ command_id: "another" }, { project_id: "foreign" }, { receipt_revision: 0 },
    { applied_version: 8 }, { status: "applied" }, { status: "applied", applied_version: 7 },
    { status: "rejected", error_code: "unknown" }, { status: "completed" }]) {
    assert.throws(() => read(patch), /Invalid Hive contract/);
  }
});
