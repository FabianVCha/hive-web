import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { HiveReceiptReadError, readHiveTestEventReceipt, isHiveTestEventReceiptAbsent } from "../.medusa/server/src/modules/hive-integration/event-receipt-reader.js";

const config = { origin: "https://hive.example.invalid", bearer: "fixture-only", source: "shop", project_id: "project" };
const event = { schema_version: 1, source: config.source, project_id: config.project_id,
  event_id: "event-1", aggregate_version: 2, record_origin: "REAL" };
const rawBody = ` ${JSON.stringify(event)}\n`;
const hash = body => createHash("sha256").update(body).digest("hex");
const key = hash(JSON.stringify([event.source, event.project_id, event.event_id]));
const native = { id: "internal-record", idempotencyKey: key, sourceKey: event.source, projectKey: event.project_id,
  externalEventId: event.event_id, aggregateVersion: 2, rawBody, payloadHash: hash(rawBody),
  receiptStatus: "RECEIVED", receiptRevision: 1, receivedAt: "2026-12-14T12:00:00.000Z", appliedVersion: null,
  errorCode: "", reviewCode: "", testOnly: true, nonReceiptField: "must not escape the adapter" };
const json = (rows, totalCount = rows.length) => Response.json({ data: { medusaEvents: rows }, totalCount });
const fetchResponse = (response) => async () => response;
const code = (value, status) => error => error instanceof HiveReceiptReadError && error.code === value &&
  (status === undefined || error.httpStatus === status) && !error.message.includes(config.bearer);

test("uses the verified encoded digest filter and returns only the wire receipt", async () => {
  const result = await readHiveTestEventReceipt(config, rawBody, { async request(url, init) {
    assert.equal(url.origin, config.origin);
    assert.equal(url.pathname, "/rest/medusaEvents");
    assert.equal(url.search, `?filter=idempotencyKey%5Beq%5D%3A%22${key}%22&limit=1`);
    assert.equal(init.headers.authorization, `Bearer ${config.bearer}`);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.cache, "no-store");
    assert.equal(init.body, undefined);
    return json([native]);
  } });
  assert.deepEqual(result, { schema_version: 1, source: event.source, project_id: event.project_id,
    event_id: event.event_id, status: "received", receipt_revision: 1, recorded_at: native.receivedAt,
    applied_version: null, error_code: null, review_code: null });
});

test("only a consistent empty collection means not found", async () => {
  assert.equal(await readHiveTestEventReceipt(config, rawBody, { request: fetchResponse(json([])) }), null);
  for (const response of [json([], 1), json([native], 0), Response.json({ totalCount: 0 }), new Response("{", {
    headers: { "content-type": "application/json" },
  })]) await assert.rejects(readHiveTestEventReceipt(config, rawBody, { request: fetchResponse(response) }),
    code("unexpected_response", 200));
  await assert.rejects(readHiveTestEventReceipt(config, rawBody, { request: fetchResponse(json([native], 2)) }),
    code("ambiguous_receipt"));
});

test("the negative control uses the same lookup without a synthetic original body", async () => {
  const missing = "absent";
  assert.equal(await isHiveTestEventReceiptAbsent(config, missing, { async request(url, init) {
    assert.equal(url.searchParams.get("filter"), `idempotencyKey[eq]:"${hash(JSON.stringify([event.source, event.project_id, missing]))}"`);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    return json([]);
  } }), true);
  assert.equal(await isHiveTestEventReceiptAbsent(config, missing, { request: fetchResponse(json([native])) }), false);
  await assert.rejects(isHiveTestEventReceiptAbsent(config, missing, {
    request: fetchResponse(new Response("not found", { status: 404 })),
  }), code("unexpected_response", 404));
});

test("rejects wrong identities, hashes or bytes even when Hive returns one record", async () => {
  for (const patch of [{ sourceKey: "other" }, { projectKey: "other" }, { externalEventId: "other" }, { aggregateVersion: 3 },
    { idempotencyKey: "same" }, { payloadHash: hash("changed") }, { rawBody: rawBody.trim() }]) {
    await assert.rejects(readHiveTestEventReceipt(config, rawBody, { request: fetchResponse(json([{ ...native, ...patch }])) }),
      code("identity_conflict"));
  }
});

test("allows only a valid test-only RECEIVED receipt in this release", async () => {
  for (const patch of [{ testOnly: false }, { receiptStatus: "APPLIED" }, { receiptStatus: "REJECTED" }]) {
    await assert.rejects(readHiveTestEventReceipt(config, rawBody, { request: fetchResponse(json([{ ...native, ...patch }])) }),
      code("unsupported_receipt"));
  }
  for (const patch of [{ errorCode: " " }, { appliedVersion: 2 }, { receiptRevision: 0 }, { receivedAt: undefined }]) {
    await assert.rejects(readHiveTestEventReceipt(config, rawBody, { request: fetchResponse(json([{ ...native, ...patch }])) }),
      code("invalid_receipt"));
  }
});

test("surfaces HTTP and transport failures without returning their bodies or following redirects", async () => {
  for (const status of [301, 401, 403, 404]) {
    await assert.rejects(readHiveTestEventReceipt(config, rawBody, {
      request: fetchResponse(new Response("private upstream error", { status })),
    }), code("unexpected_response", status));
  }
  for (const body of [new Response("<html>blocked</html>", { headers: { "content-type": "text/html" } }),
    new Response(" ".repeat(4 * 1024 * 1024 + 1), { headers: { "content-type": "application/json" } })]) {
    await assert.rejects(readHiveTestEventReceipt(config, rawBody, { request: fetchResponse(body) }),
      code("unexpected_response", 200));
  }
  await assert.rejects(readHiveTestEventReceipt(config, rawBody, {
    async request() { throw new Error(config.bearer); },
  }), code("request_failed"));
});

test("invalid origin, bearer or scope mismatch fail before any request", async () => {
  const options = { async request() { assert.fail("unexpected network request"); } };
  for (const patch of [{ origin: "http://example.invalid" }, { origin: "https://example.invalid/path" },
    { origin: "https://user@example.invalid" }, { bearer: "bad\nvalue" }, { bearer: undefined }]) {
    await assert.rejects(readHiveTestEventReceipt({ ...config, ...patch }, rawBody, options), code("invalid_config"));
  }
  await assert.rejects(readHiveTestEventReceipt({ ...config, project_id: "other" }, rawBody, options), code("invalid_event"));
});
