import { createHash } from "node:crypto";
import { parseHiveEventReceipt } from "./command-contract";

type Scope = { source: string; project_id: string };
type Config = Scope & { origin: string; bearer: string; timeoutMs?: number };
type ReadOptions = { signal?: AbortSignal; request?: typeof fetch };
type Fields = Record<string, unknown>;
const maxEventBytes = 512 * 1024;
// Hive may ignore field selection and include the JSON-escaped raw body.
const maxResponseBytes = 4 * 1024 * 1024;

export class HiveReceiptReadError extends Error {
  constructor(readonly code: "invalid_config" | "invalid_event" | "request_failed" | "unexpected_response" |
    "ambiguous_receipt" | "identity_conflict" | "unsupported_receipt" | "invalid_receipt", readonly httpStatus?: number) {
    super(`Hive test receipt read failed: ${code}`);
  }
}

function object(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function limitedJson(response: Response): Promise<unknown> {
  const stream = response.body?.getReader();
  if (!stream) throw new HiveReceiptReadError("unexpected_response", response.status);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    while (true) {
      const chunk = await stream.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxResponseBytes) throw new HiveReceiptReadError("unexpected_response", response.status);
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch {
    void stream.cancel().catch(() => {});
    throw new HiveReceiptReadError("unexpected_response", response.status);
  } finally {
    stream.releaseLock();
  }
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && value.trim() === value;
}

async function lookupReceiptRow(config: Config, eventId: string, options: ReadOptions) {
  let origin: URL;
  try { origin = new URL(config.origin); }
  catch { throw new HiveReceiptReadError("invalid_config"); }
  const timeoutMs = config.timeoutMs ?? 5000;
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" ||
    origin.search || origin.hash || typeof config.bearer !== "string" || config.bearer.length > 4096 ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(config.bearer) ||
    !identifier(config.source) || !identifier(config.project_id) ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new HiveReceiptReadError("invalid_config");
  }
  const key = digest(JSON.stringify([config.source, config.project_id, eventId]));
  const url = new URL("/rest/medusaEvents", origin);
  // The lookup key is lowercase hex, so no event identifier becomes filter syntax.
  url.searchParams.set("filter", `idempotencyKey[eq]:"${key}"`);
  url.searchParams.set("limit", "1");
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let response: Response;
  try {
    response = await (options.request ?? fetch)(url, {
      method: "GET", headers: { accept: "application/json", authorization: `Bearer ${config.bearer}` },
      redirect: "manual", cache: "no-store", signal,
    });
  } catch { throw new HiveReceiptReadError("request_failed"); }
  if (response.status !== 200 ||
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    void response.body?.cancel().catch(() => {});
    throw new HiveReceiptReadError("unexpected_response", response.status);
  }

  const payload = object(await limitedJson(response));
  const entries = object(payload?.data)?.medusaEvents;
  const count = payload?.totalCount;
  if (!Array.isArray(entries) || typeof count !== "number" || !Number.isSafeInteger(count) ||
    count < 0 || entries.length > count) throw new HiveReceiptReadError("unexpected_response", response.status);
  if (count > 1) throw new HiveReceiptReadError("ambiguous_receipt");
  if (count !== entries.length) throw new HiveReceiptReadError("unexpected_response", response.status);
  if (count === 0) return null;
  return { key, row: object(entries[0]) };
}

/** Negative control only: never fabricate an original event body for a missing ID. */
export async function isHiveTestEventReceiptAbsent(config: Config, eventId: string, options: ReadOptions = {}) {
  if (!identifier(eventId)) throw new HiveReceiptReadError("invalid_event");
  return (await lookupReceiptRow(config, eventId, options)) === null;
}

/** Opt-in HTTPS lookup of a known test-only event on the configured Hive origin. */
export async function readHiveTestEventReceipt(config: Config, rawEventBody: string, options: ReadOptions = {}) {
  const scope = { source: config.source, project_id: config.project_id };
  let event: Fields | undefined;
  try {
    if (typeof rawEventBody !== "string" || Buffer.byteLength(rawEventBody) > maxEventBytes) throw new Error();
    event = object(JSON.parse(rawEventBody));
  } catch { throw new HiveReceiptReadError("invalid_event"); }
  const version = event?.aggregate_version;
  const id = event?.event_id;
  if (event?.schema_version !== 1 || event.source !== scope.source || event.project_id !== scope.project_id ||
    event.record_origin !== "REAL" || !identifier(id) || typeof version !== "number" ||
    !Number.isSafeInteger(version) || version < 1) {
    throw new HiveReceiptReadError("invalid_event");
  }
  const lookup = await lookupReceiptRow(config, id, options);
  if (lookup === null) return null;
  const { row, key } = lookup;
  if (!row || row.idempotencyKey !== key || row.sourceKey !== scope.source || row.projectKey !== scope.project_id ||
    row.externalEventId !== id || row.aggregateVersion !== version || row.payloadHash !== digest(rawEventBody) ||
    row.rawBody !== rawEventBody) throw new HiveReceiptReadError("identity_conflict");
  if (row.testOnly !== true || row.receiptStatus !== "RECEIVED") throw new HiveReceiptReadError("unsupported_receipt");

  // Explicitly project the receipt, not the source object. Native blank code
  // fields mean null; other missing or malformed fields fail validation.
  const receipt = {
    schema_version: 1, ...scope, event_id: id, status: "received",
    receipt_revision: row.receiptRevision, recorded_at: row.receivedAt, applied_version: row.appliedVersion,
    error_code: row.errorCode === "" ? null : row.errorCode, review_code: row.reviewCode === "" ? null : row.reviewCode,
  } as const;
  try { return parseHiveEventReceipt(JSON.stringify(receipt), scope, { event_id: id, aggregate_version: version }); }
  catch { throw new HiveReceiptReadError("invalid_receipt"); }
}
