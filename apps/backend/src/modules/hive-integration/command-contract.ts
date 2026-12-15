type Fields = Record<string, unknown>;
type Scope = { source: string; project_id: string };
const commandTypes = ["catalog.upsert", "catalog.publish", "inventory.adjust", "order.cancel", "order.fulfill"] as const;
const commandRejectionCodes = ["unmapped_identity", "invalid_state", "version_conflict", "insufficient_stock", "policy_denied"] as const;
const eventRejectionCodes = ["unmapped_identity", "stale_version", "version_conflict", "policy_denied"] as const;
const maxBytes = 512 * 1024;

function invalid(field: string): never {
  throw new Error(`Invalid Hive contract: ${field}`);
}

function object(value: unknown, field: string, keys: readonly string[], optional: readonly string[] = []): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
  const result = value as Fields;
  if (Object.keys(result).some(key => !keys.includes(key) && !optional.includes(key)) ||
      keys.some(key => !Object.prototype.hasOwnProperty.call(result, key))) invalid(field);
  return result;
}

function decode(body: string): unknown {
  if (typeof body !== "string" || Buffer.byteLength(body) > maxBytes) invalid("body");
  try { return JSON.parse(body); } catch { return invalid("body"); }
}

function text(value: unknown, field: string, max = 200): string {
  if (typeof value !== "string" || !value.length || value.length > max || value.trim() !== value) invalid(field);
  return value;
}

function integer(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(field);
  return value;
}

function utc(value: unknown, field: string): void {
  const iso = text(value, field);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso) ||
      !Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString() !== iso) invalid(field);
}

function scoped(value: Fields, scope: Scope): void {
  if (value.schema_version !== 1) invalid("schema_version");
  if (text(value.source, "source") !== scope.source || text(value.project_id, "project_id") !== scope.project_id) invalid("scope");
}

export function parseHiveCommand(body: string, scope: Scope) {
  const value = object(decode(body), "command", [
    "schema_version", "source", "project_id", "command_id", "actor_id", "type", "aggregate_id", "expected_version",
    "record_origin", "data",
  ]);
  scoped(value, scope);
  const command_id = text(value.command_id, "command_id");
  text(value.actor_id, "actor_id");
  if (value.record_origin !== "REAL") invalid("record_origin");
  const aggregateId = text(value.aggregate_id, "aggregate_id");
  const type = commandTypes.find(kind => kind === value.type);
  if (!type) invalid("type");
  const expected_version = integer(value.expected_version, "expected_version", type === "catalog.upsert" ? 0 : 1, Number.MAX_SAFE_INTEGER - 1);
  let aggregate: readonly string[];
  switch (type) {
    case "catalog.upsert": {
      const data = object(value.data, "data", ["product_id", "sku", "name"], ["description", "currency", "price"]);
      aggregate = ["catalog", text(data.product_id, "product_id")];
      text(data.sku, "sku");
      text(data.name, "name");
      if (data.description !== undefined) text(data.description, "description", 10000);
      if (data.price !== undefined || data.currency !== undefined) {
        if (data.currency !== "COP" || typeof data.price !== "string" || !/^(0|[1-9]\d{0,14})\.\d{2}$/.test(data.price)) invalid("price");
      }
      break;
    }
    case "catalog.publish": {
      const data = object(value.data, "data", ["product_id", "published"]);
      aggregate = ["catalog", text(data.product_id, "product_id")];
      if (typeof data.published !== "boolean") invalid("published");
      break;
    }
    case "inventory.adjust": {
      const data = object(value.data, "data", ["inventory_item_id", "location_id", "delta", "reason"]);
      aggregate = ["inventory", text(data.inventory_item_id, "inventory_item_id"), text(data.location_id, "location_id")];
      const delta = integer(data.delta, "delta", -Number.MAX_SAFE_INTEGER);
      if (delta === 0) invalid("delta");
      if (data.reason !== "receipt" && data.reason !== "correction") invalid("reason");
      if (data.reason === "receipt" && delta < 0) invalid("delta");
      break;
    }
    case "order.cancel": {
      const data = object(value.data, "data", ["order_id", "reason"]);
      aggregate = ["order", text(data.order_id, "order_id")];
      if (data.reason !== "customer_request" && data.reason !== "operator_decision") invalid("reason");
      break;
    }
    case "order.fulfill": {
      const data = object(value.data, "data", ["order_id", "location_id", "items"]);
      aggregate = ["order", text(data.order_id, "order_id")];
      text(data.location_id, "location_id");
      if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 200) invalid("items");
      const seen = new Set<string>();
      for (const line of data.items) {
        const item = object(line, "line", ["line_id", "quantity"]);
        const id = text(item.line_id, "line_id");
        if (seen.has(id)) invalid("line_id");
        seen.add(id);
        integer(item.quantity, "quantity", 1);
      }
      break;
    }
  }
  if (aggregate[1] !== aggregateId) invalid("aggregate_id");
  return { command_id, type, expected_version, aggregate, body };
}

export function parseHiveCommandReceipt(body: string, scope: Scope, command: ReturnType<typeof parseHiveCommand>) {
  const value = object(decode(body), "receipt", [
    "schema_version", "source", "project_id", "command_id", "status", "receipt_revision", "recorded_at",
    "applied_version", "error_code",
  ]);
  scoped(value, scope);
  if (value.command_id !== command.command_id) invalid("command_id");
  utc(value.recorded_at, "recorded_at");
  integer(value.receipt_revision, "receipt_revision", 1);
  switch (value.status) {
    case "received":
      if (value.applied_version !== null || value.error_code !== null) invalid("received");
      break;
    case "applied":
      if (value.applied_version !== command.expected_version + 1 || value.error_code !== null) invalid("applied");
      break;
    case "rejected":
      if (value.applied_version !== null || !commandRejectionCodes.some(code => code === value.error_code)) invalid("rejected");
      break;
    default: invalid("status");
  }
  return value;
}

export function parseHiveEventReceipt(body: string, scope: Scope, event: { event_id: string; aggregate_version: number }) {
  const value = object(decode(body), "event receipt", [
    "schema_version", "source", "project_id", "event_id", "status", "receipt_revision", "recorded_at",
    "applied_version", "error_code", "review_code",
  ]);
  scoped(value, scope);
  if (value.event_id !== event.event_id) invalid("event_id");
  utc(value.recorded_at, "recorded_at");
  integer(value.receipt_revision, "receipt_revision", 1);
  switch (value.status) {
    case "received":
      if (value.applied_version !== null || value.error_code !== null ||
          (value.review_code !== null && value.review_code !== "version_gap")) invalid("received");
      break;
    case "applied":
      if (value.applied_version !== event.aggregate_version || value.error_code !== null ||
          value.review_code !== null) invalid("applied");
      break;
    case "rejected":
      if (value.applied_version !== null || value.review_code !== null ||
          !eventRejectionCodes.some(code => code === value.error_code)) invalid("rejected");
      break;
    default: invalid("status");
  }
  return value;
}
