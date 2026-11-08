import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DiagnosticLog, listDiagnosticLogFiles, readDailySummary } from "../src/index.ts";
import { maintainDiagnosticArchives } from "../src/archive.ts";
import { addEntry, normalizeMessage } from "../src/daily-summary.ts";

function today(): string {
  const date = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function fill(log: DiagnosticLog): void {
  log.info("process", "runtime_started", { appVersion: "0.1.0-beta.170" });
  for (let index = 0; index < 40; index += 1) {
    log.info("tool", "finished", { name: index % 4 ? "read" : "bash", durationMs: 2 ** (index % 10), resultBytes: 100 });
    log.info("model", "response_finished", { provider: "anthropic", model: "claude-opus-5-5", inputTokens: 10, cacheReadTokens: 1_000 });
  }
  log.error("model", "response_finished", new Error("429 rate_limit_error request req_0123456789"), { provider: "anthropic", model: "claude-opus-5-5" });
  log.warn("mcp", "mcp_disconnected", { server: "beeswax" });
}

test("archives are digested into a permanent daily summary before retention deletes them", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "coilcoil-daily-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A small segment size forces several rotations, so more than one archive feeds the day.
  const log = new DiagnosticLog({ directory, process: "runtime", maxBytes: 4 * 1024 });
  fill(log);
  await log.close();

  const summary = (await readDailySummary(directory, today()))!;
  assert.ok(summary, "a summary for today exists");
  assert.ok(summary.sources.length > 1, `fed by ${summary.sources.length} archives`);
  assert.equal(summary.events["runtime|info|tool|finished"], 40);
  assert.equal(summary.events["runtime|error|model|response_finished"], 1, "the .errors mirror is not counted twice");
  assert.equal(summary.byDimension["tool|finished|bash|info"], 10);
  assert.equal(summary.byDimension["mcp|mcp_disconnected|beeswax|warn"], 1);
  const durations = summary.numbers["tool|finished|*|durationMs"]!;
  assert.equal(durations.n, 40);
  assert.equal(durations.max, 512);
  assert.equal(Object.values(durations.hist!).reduce((sum, count) => sum + count, 0), 40);
  assert.equal(summary.numbers["model|response_finished|anthropic/claude-opus-5-5|cacheReadTokens"]!.sum, 40_000);
  assert.equal(summary.versions["0.1.0-beta.170"], 1);
  assert.deepEqual(Object.keys(summary.errors), ["model|response_finished|N rate_limit_error request req_N"]);

  // A second maintenance pass must not count the same archives again.
  await maintainDiagnosticArchives(directory, { maxTotalBytes: 256 * 1024 * 1024, retentionDays: 7, errorRetentionDays: 30 });
  assert.deepEqual(await readDailySummary(directory, today()), summary);

  // Retention removes every archive; the digest stays.
  await maintainDiagnosticArchives(directory, { maxTotalBytes: 1, retentionDays: 1e-9, errorRetentionDays: 1e-9 });
  assert.equal(listDiagnosticLogFiles(directory).length, 0);
  assert.deepEqual(await readDailySummary(directory, today()), summary);
  assert.ok(readdirSync(join(directory, "daily")).includes(`${today()}.json`));
});

test("a new writer on the same day adds to the existing summary", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "coilcoil-daily-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = new DiagnosticLog({ directory, process: "runtime" });
  first.info("tool", "finished", { name: "read", durationMs: 3 });
  await first.close();
  const second = new DiagnosticLog({ directory, process: "main" });
  second.info("process", "app_started", { version: "0.1.0-beta.170" });
  await second.close();
  const summary = (await readDailySummary(directory, today()))!;
  assert.equal(summary.events["runtime|info|tool|finished"], 1);
  assert.equal(summary.events["main|info|process|app_started"], 1);
  assert.equal(summary.versions["0.1.0-beta.170"], 1);
});

test("distinct keys are capped so a noisy day cannot grow the file without bound", () => {
  const summary = { version: 1, day: "d", sources: [], events: {}, byDimension: {}, numbers: {}, errors: {}, versions: {} };
  for (let index = 0; index < 2_500; index += 1) {
    addEntry(summary, { ts: 1, level: "info", process: "runtime", scope: "s", event: `event-${index}` });
  }
  assert.equal(Object.keys(summary.events).length, 2_001);
  assert.equal((summary.events as Record<string, number>).other, 500);
  assert.equal(normalizeMessage("  a\n\nb 1234567 "), "a b N");
});
