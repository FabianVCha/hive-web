import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { ExecArgs } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { HiveCommandIntakeWorker, HiveIntakeBlocked, pollHiveCommands, type HiveCommandFeed } from "../modules/hive-integration/command-intake-worker";
import { parseHiveCommand, parseHiveCommandReceipt } from "../modules/hive-integration/command-contract";

const scope = { source: "test-feed", project_id: "test-project" };
const command = (command_id: string, published = true) => JSON.stringify({
  schema_version: 1, ...scope, command_id, actor_id: "test-operator", type: "catalog.publish",
  aggregate_id: "product", expected_version: 1, record_origin: "REAL", data: { product_id: "product", published },
});
const page = (next_cursor: string | null, bodies: string[] = [], has_more = false) => ({
  next_cursor, has_more, entries: bodies.map(body => ({ body })),
});

export default async function testIntake({ container }: ExecArgs) {
  const receiptFile = process.env.HIVE_INTAKE_TEST_RECEIPTS;
  if (!receiptFile || !process.env.DATABASE_URL ||
      new URL(process.env.DATABASE_URL).pathname !== "/hive_persistence_test") {
    throw new Error("A disposable test database and receipt fixture file are required");
  }
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION);
  const sql = (table: string) => db(table).where(scope);
  const cursor = async () => (await sql("hive_command_cursor").first())?.cursor;
  const intake = () => sql("hive_command_intake_receipt").orderBy("command_id");
  const inbox = () => sql("hive_command").orderBy("command_id");
  const remote = new Map<string, string>();
  let submissions = 0;
  const stub: HiveCommandFeed = {
    async readCommands({ cursor }) { return page(cursor); },
    async readCommandReceipt({ command_id }) { return remote.get(command_id) ?? null; },
    async recordCommandReceipt({ command_id, body }) {
      submissions++;
      assert.equal(remote.get(command_id) ?? body, body);
      remote.set(command_id, body);
    },
  };
  const worker = (changes: Partial<HiveCommandFeed> = {}) => new HiveCommandIntakeWorker(db, scope, { ...stub, ...changes });
  if (process.env.HIVE_INTAKE_TEST_RESTART !== "1") {
    await assert.rejects(worker({
      async readCommands({ cursor, limit }) {
        assert.equal(cursor, null);
        assert.equal(limit, 10);
        return page("p1", [command("first")], true);
      },
      async recordCommandReceipt(receipt) {
        await stub.recordCommandReceipt(receipt);
        await writeFile(receiptFile, receipt.body);
        throw new Error("timeout after remote intake");
      },
    }).tick(), /timeout after remote intake/);
    assert.equal(await cursor(), "p1");
    assert.equal((await inbox())[0].status, "pending");
    assert.equal((await intake())[0].confirmed_at, null);
    return;
  }

  const persisted = await readFile(receiptFile, "utf8");
  remote.set("first", persisted);
  assert.equal(parseHiveCommandReceipt(persisted, scope, parseHiveCommand(command("first"), scope)).status, "received");
  await worker({
    async readCommands({ cursor }) {
      assert.equal(cursor, "p1");
      assert.ok((await intake())[0].confirmed_at);
      return page("p2", [command("first"), command("second")]);
    },
  }).tick();
  assert.equal(submissions, 1, "Retry after restart must not submit the first receipt again");
  assert.equal(remote.get("first"), persisted);
  assert.equal(await cursor(), "p2");
  assert.ok((await intake()).every(row => row.confirmed_at));
  assert.deepEqual((await inbox()).map(row => [row.command_id, row.status]), [["first", "pending"], ["second", "pending"]]);

  await assert.rejects(worker({ async readCommands() { return page("conflict", [command("rollback"), command("first", false)]); } }).tick(),
    (error: unknown) => error instanceof HiveIntakeBlocked && error.code === "identity_conflict");
  assert.equal(await cursor(), "p2");
  assert.equal((await inbox()).length, 2);
  assert.equal((await intake()).length, 2);
  await assert.rejects(worker({ async readCommands() { return page("foreign", [command("foreign").replace("test-project", "foreign")]); } }).tick(),
    (error: unknown) => error instanceof HiveIntakeBlocked && error.code === "invalid_command");
  await assert.rejects(worker({ async readCommands({ cursor }) { return page(cursor, [], true); } }).tick(),
    (error: unknown) => error instanceof HiveIntakeBlocked && error.code === "invalid_page");
  assert.equal(await cursor(), "p2");

  let reads = 0;
  let release!: () => void;
  const both = new Promise<void>(resolve => { release = resolve; });
  const race: Pick<HiveCommandFeed, "readCommands"> = {
    async readCommands({ cursor }) {
      assert.equal(cursor, "p2");
      if (++reads === 2) release();
      await both;
      return page("p3", [command("third")]);
    },
  };
  await Promise.all([worker(race).tick(), worker(race).tick()]);
  assert.equal(await cursor(), "p3");
  assert.equal((await inbox()).length, 3);
  assert.equal((await intake()).length, 3);

  await assert.rejects(worker({
    async readCommands({ cursor }) { assert.equal(cursor, "p3"); return page("p4", [command("fourth")]); },
    async recordCommandReceipt() {}, // Transport success without durable receipt.
  }).tick(), /not yet visible/);
  assert.equal(await cursor(), "p4");
  assert.equal((await sql("hive_command_intake_receipt").where({ command_id: "fourth" }).first()).confirmed_at, null);
  await worker().tick();
  assert.ok((await sql("hive_command_intake_receipt").where({ command_id: "fourth" }).first()).confirmed_at);

  await assert.rejects(worker({
    async readCommands() { return page("p5", [command("fifth")]); },
    async readCommandReceipt() { return "{}"; },
  }).tick(), (error: unknown) => error instanceof HiveIntakeBlocked && error.code === "receipt_conflict");
  assert.equal((await sql("hive_command_intake_receipt").where({ command_id: "fifth" }).first()).confirmed_at, null);
  await worker().tick();

  const abort = new AbortController();
  let retries = 0;
  await pollHiveCommands(worker({
    async readCommands() { throw new Error("simulated network outage"); },
  }), abort.signal, { pollMs: 1, onRetry({ consecutive_failures, delay_ms }) {
    retries++;
    assert.equal(consecutive_failures, 1);
    assert.ok(delay_ms >= 1 && delay_ms <= 2);
    abort.abort();
  } });
  assert.equal(retries, 1);
}
