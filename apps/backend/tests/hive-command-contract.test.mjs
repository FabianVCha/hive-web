import assert from "node:assert/strict";
import test from "node:test";
import { parseHiveCommand, parseHiveCommandReceipt } from "../src/modules/hive-integration/command-contract.ts";

const scope = { source: "test-store", project_id: "test-project" };
const date = "2026-12-14T12:00:00.000Z";
const envelope = { schema_version: 1, ...scope, command_id: "test-command", actor_id: "test-operator",
  issued_at: date, expected_version: 7 };
const cases = {
  "catalog.upsert": [{ hive_product_id: "product", sku: "TEST-01", name: "Example", description_text: null,
    image_asset_ids: ["approved-image"], currency: "COP", price: "100.00" }, ["catalog", "product"]],
  "catalog.publish": [{ hive_product_id: "product", published: true }, ["catalog", "product"]],
  "inventory.adjust": [{ inventory_item_id: "item", location_id: "location", sku: "TEST-01", delta: 5, reason: "receipt" },
    ["inventory", "item", "location"]],
  "order.cancel": [{ order_id: "order", reason: "customer_request" }, ["order", "order"]],
  "order.fulfill": [{ order_id: "order", location_id: "location", lines: [{ line_id: "line", quantity: 1 }] }, ["order", "order"]],
};
const command = (type, data = cases[type][0], fields = {}) => JSON.stringify({ ...envelope, type, data, ...fields });
const parse = body => parseHiveCommand(body, scope);

for (const [type, [, aggregate]] of Object.entries(cases)) {
  test(`${type} is scoped and preserves the serialized body`, () => {
    const body = ` ${command(type)}\n`;
    assert.deepEqual(parse(body), { command_id: "test-command", type, expected_version: 7, aggregate, body });
  });
}

test("only a new catalog upsert may use version zero", () => {
  assert.equal(parse(command("catalog.upsert", undefined, { expected_version: 0 })).expected_version, 0);
  assert.throws(() => parse(command("catalog.publish", undefined, { expected_version: 0 })), /expected_version/);
});

test("scope, types, versions, UTC and request size fail closed", () => {
  for (const override of [
    { source: "foreign" }, { project_id: "foreign" }, { schema_version: 2 }, { command_id: " " },
    { expected_version: Number.MAX_SAFE_INTEGER }, { type: "order.refund" }, { issued_at: "2026-02-30T12:00:00.000Z" },
    { claimed_admin: true },
  ]) assert.throws(() => parse(command("order.cancel", undefined, override)), /Invalid Hive contract/);
  assert.throws(() => parse(" ".repeat(512 * 1024 + 1)), /body/);
});

test("catalog edits reject floats, extra fields, non-COP and unapproved URL syntax", () => {
  const [data] = cases["catalog.upsert"];
  for (const patch of [{ price: 100 }, { price: "100.001" }, { currency: "USD" }, { is_published: true },
    { private_notes: "example" }, { image_asset_ids: ["https://example.invalid/image"] },
    { image_asset_ids: ["repeat", "repeat"] }]) {
    assert.throws(() => parse(command("catalog.upsert", { ...data, ...patch })), /Invalid Hive contract/);
  }
});

test("inventory accepts a negative correction but not a snapshot, zero, or negative receipt", () => {
  const [data] = cases["inventory.adjust"];
  assert.doesNotThrow(() => parse(command("inventory.adjust", { ...data, delta: -2, reason: "correction" })));
  for (const patch of [{ delta: 0 }, { delta: 0.5 }, { delta: -2 }, { stocked_quantity: 50 }]) {
    assert.throws(() => parse(command("inventory.adjust", { ...data, ...patch })), /Invalid Hive contract/);
  }
});

test("partial fulfillment requires positive quantities and unique line IDs", () => {
  const [data] = cases["order.fulfill"];
  for (const lines of [[], [{ line_id: "line", quantity: 0 }], [...data.lines, ...data.lines]]) {
    assert.throws(() => parse(command("order.fulfill", { ...data, lines })), /Invalid Hive contract/);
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
