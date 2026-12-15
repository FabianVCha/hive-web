import { setTimeout } from "node:timers/promises";
import type { Knex } from "@medusajs/framework/mikro-orm/knex";
import { parseHiveCommand } from "./command-contract";
import { HiveJournal } from "./journal";

type Scope = { source: string; project_id: string };
type Identity = Scope & { command_id: string };
type Receipt = Identity & { body: string };
type Cursor = string | null;
const scopeKey = ["source", "project_id"];
const receiptKey = [...scopeKey, "command_id"];
const maxPageBytes = 4 * 1024 * 1024;
const pageLimit = 10;

// An approved adapter supplies auth, bounded HTTPS reads, timeout and abort.
// No adapter or worker is registered in the running application by this module.
export interface HiveCommandFeed {
  readCommands(request: Scope & { cursor: Cursor; limit: number }, signal?: AbortSignal): Promise<unknown>;
  readCommandReceipt(identity: Identity, signal?: AbortSignal): Promise<string | null>;
  recordCommandReceipt(receipt: Receipt, signal?: AbortSignal): Promise<void>;
}

export class HiveIntakeBlocked extends Error {
  constructor(readonly code: "invalid_page" | "invalid_command" | "identity_conflict" | "receipt_conflict" | "expired_cursor") {
    super(`Hive command intake blocked: ${code}`);
  }
}

function page(value: unknown, cursor: Cursor, scope: Scope) {
  const payload = value as { entries?: unknown; next_cursor?: unknown; has_more?: unknown } | null;
  if (!payload || typeof payload !== "object" || Object.keys(payload).length !== 3 ||
      !Array.isArray(payload.entries) || payload.entries.length > pageLimit || typeof payload.has_more !== "boolean") {
    throw new HiveIntakeBlocked("invalid_page");
  }
  const next = payload.next_cursor;
  if (payload.entries.length === 0 ? payload.has_more || next !== cursor :
      typeof next !== "string" || !next.length || next.length > 4096 || next === cursor) {
    throw new HiveIntakeBlocked("invalid_page");
  }
  let bytes = 0;
  const commands = payload.entries.map(entry => {
    if (!entry || typeof entry !== "object" || Object.keys(entry).length !== 1 || typeof entry.body !== "string") {
      throw new HiveIntakeBlocked("invalid_page");
    }
    bytes += Buffer.byteLength(entry.body);
    if (bytes > maxPageBytes) throw new HiveIntakeBlocked("invalid_page");
    try { return parseHiveCommand(entry.body, scope); }
    catch { throw new HiveIntakeBlocked("invalid_command"); }
  });
  return { commands, next: next as Cursor };
}

export class HiveCommandIntakeWorker {
  private readonly scope: Scope;

  constructor(private readonly db: Knex, scope: Scope, private readonly feed: HiveCommandFeed) {
    for (const value of [scope.source, scope.project_id]) {
      if (typeof value !== "string" || value.length === 0 || value.length > 200 || value.trim() !== value) {
        throw new Error("Invalid Hive intake scope");
      }
    }
    this.scope = { source: scope.source, project_id: scope.project_id };
  }

  async tick(signal?: AbortSignal): Promise<void> {
    await this.confirmReceipts(signal);
    signal?.throwIfAborted();
    const saved = await this.db<{ cursor: Cursor }>("hive_command_cursor").where(this.scope).first();
    const cursor = saved?.cursor ?? null;
    const input = page(await this.feed.readCommands({ ...this.scope, cursor, limit: pageLimit }, signal), cursor, this.scope);
    signal?.throwIfAborted();
    if (input.commands.length === 0) return;

    await this.db.transaction(async tx => {
      const checkpoint = tx<Scope & { cursor?: Cursor }>("hive_command_cursor");
      await checkpoint.clone().insert(this.scope).onConflict(scopeKey).ignore();
      const current = await checkpoint.clone().where(this.scope).forUpdate().first();
      if (!current || current.cursor !== cursor) return; // Another worker committed the fetched page.
      const journal = new HiveJournal(tx);
      for (const command of input.commands) {
        const identity = { ...this.scope, command_id: command.command_id };
        const result = await journal.recordCommand(this.scope, command.command_id, command.body);
        if (result.outcome === "conflict") throw new HiveIntakeBlocked("identity_conflict");
        if (result.status !== "pending") continue;
        const body = JSON.stringify({ schema_version: 1, ...identity, status: "received", receipt_revision: 1,
          recorded_at: new Date().toISOString(), applied_version: null, error_code: null });
        await tx("hive_command_intake_receipt").insert({ ...identity, body }).onConflict(receiptKey).ignore();
      }
      await checkpoint.clone().where(this.scope).update({ cursor: input.next });
    }, { isolationLevel: "read committed" });

    await this.confirmReceipts(signal);
  }

  private async confirmReceipts(signal?: AbortSignal): Promise<void> {
    const rows = await this.db<Receipt>("hive_command_intake_receipt").where(this.scope)
      .whereNull("confirmed_at").select("command_id", "body").orderBy(["queued_at", "command_id"]).limit(pageLimit);
    for (const row of rows) {
      signal?.throwIfAborted();
      const identity = { ...this.scope, command_id: row.command_id };
      let persisted = await this.feed.readCommandReceipt(identity, signal);
      if (persisted === null) {
        await this.feed.recordCommandReceipt({ ...identity, body: row.body }, signal);
        persisted = await this.feed.readCommandReceipt(identity, signal);
      }
      if (persisted === null) throw new Error("Hive intake receipt is not yet visible");
      if (persisted !== row.body) throw new HiveIntakeBlocked("receipt_conflict");
      await this.db("hive_command_intake_receipt").where(identity)
        .whereNull("confirmed_at").update({ confirmed_at: this.db.fn.now() });
    }
  }
}

// Run only after a caller explicitly wires a sandbox feed. Blocking protocol
// errors require review; network/DB errors retry without logging private data.
export async function pollHiveCommands(
  worker: HiveCommandIntakeWorker, signal: AbortSignal,
  options: { pollMs?: number; onRetry?: (event: { consecutive_failures: number; delay_ms: number }) => void } = {},
): Promise<void> {
  const { pollMs = 5000, onRetry } = options;
  if (!Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 60_000) throw new Error("Invalid Hive poll interval");
  let failures = 0;
  while (!signal.aborted) {
    let delay = pollMs;
    try {
      await worker.tick(signal);
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HiveIntakeBlocked) throw error;
      failures++;
      const ceiling = Math.min(60_000, pollMs * 2 ** Math.min(failures, 16));
      delay = Math.ceil(ceiling * (0.5 + Math.random() * 0.5));
      onRetry?.({ consecutive_failures: failures, delay_ms: delay });
    }
    try { await setTimeout(delay, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}
