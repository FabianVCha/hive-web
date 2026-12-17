import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const backend = fileURLToPath(new URL("../", import.meta.url));
const source = "src/modules/hive-integration/event-receipt-reader.ts";
const report = {
  commit: null,
  command: "node apps/backend/scripts/diagnose-hive-event-receipt.mjs",
  existing: { http_status: null, identity_matches: null, test_only: null, validation: "not_run",
    receipt_status: null, receipt_revision: null, payload_hash_matches: null },
  negative: { http_status: null, result: "not_run" },
};

function input(name) {
  const value = process.env[name];
  if (!value) throw new Error("missing_input");
  return value;
}

function originalBody(path, config, expectedId) {
  const file = statSync(path);
  if (!file.isFile() || file.size > 512 * 1024 || (file.mode & 0o077) !== 0) throw new Error("invalid_fixture");
  const bytes = readFileSync(path);
  if (bytes.length > 512 * 1024) throw new Error("invalid_fixture");
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!Buffer.from(body, "utf8").equals(bytes)) throw new Error("invalid_fixture");
  const event = JSON.parse(body);
  if (event?.event_id !== expectedId || event.source !== config.source || event.project_id !== config.project_id) {
    throw new Error("fixture_scope_mismatch");
  }
  return body;
}

function observedGet(target) {
  return async (url, init) => {
    if (init?.method !== "GET" || init.redirect !== "manual" || init.body != null) throw new Error("unsafe_request");
    const response = await fetch(url, init);
    target.http_status = response.status;
    return response;
  };
}

async function main() {
  const git = args => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  report.existing.validation = "blocked_checkout";
  report.commit = git(["rev-parse", "--verify", "HEAD"]);
  git(["diff", "HEAD", "--quiet", "--", `apps/backend/${source}`,
    "apps/backend/src/modules/hive-integration/command-contract.ts", "apps/backend/scripts/diagnose-hive-event-receipt.mjs"]);
  report.existing.validation = "blocked_inputs";
  const config = { origin: input("HIVE_RECEIPT_ORIGIN"), bearer: input("HIVE_RECEIPT_READ_TOKEN"),
    source: input("HIVE_RECEIPT_SOURCE"), project_id: input("HIVE_RECEIPT_PROJECT_ID") };
  const eventId = input("HIVE_RECEIPT_EVENT_ID");
  const missingId = input("HIVE_RECEIPT_MISSING_EVENT_ID");
  if (missingId === eventId || [eventId, missingId].some(id => id.length > 200 || id.trim() !== id)) {
    throw new Error("invalid_control_identity");
  }
  const file = input("HIVE_RECEIPT_BODY_FILE");
  report.existing.validation = "blocked_fixture";
  const body = originalBody(file, config, eventId);

  // Compile just the two modules from this checkout; neither boot Medusa nor
  // let an older build or the compiler's environment supply the read token.
  report.existing.validation = "blocked_compile";
  const dir = mkdtempSync(join(tmpdir(), "hive-receipt-diagnostic-"));
  try {
    writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
    execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "--module", "node16", "--target", "es2021",
      "--types", "node", "--strictNullChecks", "--skipLibCheck", "--noEmitOnError", "--outDir", dir, source], {
      cwd: backend, env: {}, stdio: ["ignore", "pipe", "pipe"],
    });
    const { readHiveTestEventReceipt, isHiveTestEventReceiptAbsent, HiveReceiptReadError } =
      await import(pathToFileURL(join(dir, "event-receipt-reader.js")).href);
    try {
      const receipt = await readHiveTestEventReceipt(config, body, { request: observedGet(report.existing) });
      if (receipt) {
        // The adapter only returns after these checks and its existing receipt validator succeed.
        Object.assign(report.existing, { identity_matches: true, test_only: true, validation: "passed",
          receipt_status: receipt.status, receipt_revision: receipt.receipt_revision, payload_hash_matches: true });
      } else report.existing.validation = "not_found";
    } catch (error) {
      report.existing.validation = error instanceof HiveReceiptReadError ? error.code : "failed";
    }
    try {
      const missing = await isHiveTestEventReceiptAbsent(config, missingId, { request: observedGet(report.negative) });
      report.negative.result = missing ? "not_found" : "unexpected_receipt";
    } catch (error) {
      report.negative.result = error instanceof HiveReceiptReadError ? error.code : "failed";
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

try { await main(); }
catch { /* Report only the stage already recorded above, never the underlying error. */ }
console.log(JSON.stringify(report));
if (report.existing.validation !== "passed" || report.negative.result !== "not_found") process.exitCode = 1;
