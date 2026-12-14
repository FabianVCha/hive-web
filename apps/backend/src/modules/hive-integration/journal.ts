import { createHash } from "node:crypto";
import type { Knex } from "@medusajs/framework/mikro-orm/knex";

type Scope = { source: string; project_id: string };
type Direction = "inbound" | "outbound";
type Status = "pending" | "applied" | "rejected";
type Result = { outcome: "accepted" | "replayed"; status: Status } | { outcome: "conflict" };
type Stored = { content_hash: string; direction?: Direction; body: string; status: Status };

export class HiveJournal {
  // A caller can pass its own READ COMMITTED transaction to write alongside a local effect.
  constructor(private readonly db: Knex) {}

  recordEvent(scope: Scope, eventId: string, direction: Direction, body: string): Promise<Result> {
    return this.record("hive_event", scope, "event_id", eventId, body, direction);
  }

  recordCommand(scope: Scope, commandId: string, body: string): Promise<Result> {
    return this.record("hive_command", scope, "command_id", commandId, body);
  }

  private async record(
    table: "hive_event" | "hive_command",
    scope: Scope,
    key: "event_id" | "command_id",
    id: string,
    body: string,
    direction?: Direction,
  ): Promise<Result> {
    for (const part of [scope.source, scope.project_id, id]) {
      if (typeof part !== "string" || !part.length || part.length > 200 || part.trim() !== part) {
        throw new Error("Invalid Hive journal identity");
      }
    }
    // Store the already validated wire body, not request headers, and retain exact
    // bytes so an outbound retry can use the original representation.
    if (typeof body !== "string" || Buffer.byteLength(body) > 512 * 1024) {
      throw new Error("Invalid Hive journal body");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw new Error("Invalid Hive journal body"); }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid Hive journal body");
    }
    const content_hash = createHash("sha256").update(body, "utf8").digest("hex");
    const identity = { source: scope.source, project_id: scope.project_id, [key]: id };
    const row = direction === undefined ? { ...identity, body, content_hash } : { ...identity, body, content_hash, direction };
    const [inserted] = await this.db(table).insert(row).onConflict(["source", "project_id", key]).ignore()
      .returning<{ status: Status }[]>("status");
    if (inserted) return { outcome: "accepted", status: inserted.status };

    // The constraint arbitrates concurrent inserts. A separate statement gets a
    // fresh snapshot at READ COMMITTED after PostgreSQL waits for the winner.
    const previous = await this.db<Stored>(table).where(identity).first();
    if (!previous) throw new Error("Hive journal entry missing after conflict");
    if (previous.content_hash !== content_hash || previous.body !== body || previous.direction !== direction) {
      return { outcome: "conflict" };
    }
    return { outcome: "replayed", status: previous.status };
  }
}
