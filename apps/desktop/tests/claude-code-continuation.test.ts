import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveClaudeCodeContinuation, type ClaudeContinuationOptions } from "../src/main/claude-code-continuation.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const jsonl = (...records: unknown[]) => records.map((record) => JSON.stringify(record) + "\n").join("");
const emptySelection = (id: string) => ["ai-title", "agent-name", "session-owner", "cost-state"].map((type) => ({ type, sessionId: id }));
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coil-claude-continuation-")));
  const cwd = join(root, "workspace"), configDirectory = join(root, "config"), project = join(configDirectory, "projects", "project");
  await Promise.all([mkdir(cwd), mkdir(project, { recursive: true })]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = (id: string) => join(project, `${id}.jsonl`);
  const message = (id: string, text = "Real conversation", extra: Record<string, unknown> = {}) => ({
    type: "user", sessionId: id, cwd, timestamp: "2026-11-03T09:00:00Z", message: { content: text }, ...extra,
  });
  const pointer = (id: string, to: string) => ({ type: "continued-in", sessionId: id, continuedInSessionId: to, timestamp: "2026-11-04T09:00:00Z" });
  const write = (id: string, ...records: unknown[]) => writeFile(path(id), jsonl(...records));
  const options: ClaudeContinuationOptions = { id: A, path: path(A), cwd, configDirectory };
  return { root, cwd, configDirectory, project, path, message, pointer, write, options };
}

test("only an owned exact transcript's native links select its deepest recoverable continuation", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B));
  await f.write(B, f.message(B, "Compacted context", { isCompactSummary: true, isMeta: true }), f.pointer(B, C));
  await f.write(C, f.message(C, "Latest real work"));
  await f.write(D, f.message(D, "Unrelated newer conversation"));
  const value = await resolveClaudeCodeContinuation(f.options);
  assert.equal(value.status, "resolved"); assert.deepEqual(value.final, { id: C, path: f.path(C) });
  assert.deepEqual(value.chain.map((step) => [step.from, step.to]), [[A, B], [B, C]]);
  assert.equal(value.files.length, 3); assert.equal(value.files.some((file) => file.id === D), false);
  assert.ok(value.chain.every((step) => step.offset > 0));
  assert.equal(JSON.stringify(value).includes("Real conversation"), false, "proof never contains prompt or response text");
});

test("a missing late pointer never hides the one valid continuation, and an empty further shell is skipped", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B), f.pointer(A, C), { type: "user", sessionId: A, cwd: f.cwd,
    message: { content: "<local-command-stdout>Exit</local-command-stdout>" } });
  await f.write(B, f.message(B), f.pointer(B, D));
  await f.write(D, { type: "custom-title", sessionId: D, cwd: f.cwd, customTitle: "Empty shell" });
  const value = await resolveClaudeCodeContinuation(f.options);
  assert.equal(value.status, "resolved"); assert.equal(value.final?.id, B);
  assert.ok(value.issues.some((issue) => issue.code === "target-missing" && issue.id === C));
  assert.ok(value.issues.some((issue) => issue.code === "no-recoverable-content" && issue.id === D));
});

test("a cancelled native history selection containing only metadata keeps the original complete conversation", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B));
  await f.write(B, ...emptySelection(B));
  const value = await resolveClaudeCodeContinuation(f.options);
  assert.equal(value.status, "unchanged"); assert.deepEqual(value.final, { id: A, path: f.path(A) });
  assert.deepEqual(value.chain, []);
  assert.ok(value.issues.some((issue) => issue.code === "empty-selection-destination" && issue.id === B));
  assert.ok(value.files.some((file) => file.id === B), "the ignored file remains part of the final stale-proof check");
  await appendFile(f.path(B), jsonl(f.message(B, "The selected session now has actual context")));
  const populated = await resolveClaudeCodeContinuation(f.options);
  assert.equal(populated.status, "resolved"); assert.equal(populated.final?.id, B, "a populated destination must not stay cached as empty");
});

test("empty picker destinations neither hide real continuation content nor become intermediate identity links", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B), f.pointer(A, C));
  await f.write(B, f.message(B, "Latest complete context"), f.pointer(B, D));
  await f.write(C, ...emptySelection(C)); await f.write(D, ...emptySelection(D));
  const value = await resolveClaudeCodeContinuation(f.options);
  assert.equal(value.status, "resolved"); assert.equal(value.final?.id, B);
  assert.deepEqual(value.chain.map((step) => step.to), [B]);
  await f.write(A, f.message(A), f.pointer(A, C));
  await appendFile(f.path(C), jsonl(f.pointer(C, B)));
  const intermediate = await resolveClaudeCodeContinuation(f.options);
  assert.equal(intermediate.status, "unresolved"); assert.equal(intermediate.final, undefined);
});

test("only verified metadata emptiness permits keeping the original, without hiding missing or invalid destinations", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B));
  const records = emptySelection(B);
  for (const extra of [{ isSidechain: true }, { sessionId: C }, { cwd: null }, { cwd: "relative" }, { cwd: join(f.root, "another-project") },
    { message: null }, { summary: "Unrecognized context" }, { continuedInSessionId: C }, { type: "unknown-native-record" }]) {
    await f.write(B, ...records.slice(0, -1), { ...records.at(-1), ...extra });
    const invalid = await resolveClaudeCodeContinuation(f.options);
    assert.equal(invalid.status, "unresolved", JSON.stringify(extra)); assert.equal(invalid.final, undefined);
  }
  await writeFile(f.path(B), jsonl(...records) + '{"type":"user"');
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unresolved");
  await f.write(B, { ...records[0], cwd: f.cwd }, { ...records[1], cwd: join(f.root, "another-project") });
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unresolved", "a matching first cwd cannot hide a conflicting later metadata cwd");
  await f.write(B, ...records); await appendFile(f.path(A), jsonl(f.pointer(A, C)));
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unresolved", "an empty sibling cannot conceal a missing destination");
  await f.write(A, f.message(A, "startup", { isMeta: true }), f.pointer(A, B));
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unresolved", "a startup-only source has no context to retain");
});

test("independent valid leaves are ambiguous, but convergent links are one conversation", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B), f.pointer(A, C));
  await f.write(B, f.message(B)); await f.write(C, f.message(C));
  const ambiguous = await resolveClaudeCodeContinuation(f.options);
  assert.equal(ambiguous.status, "ambiguous"); assert.equal(ambiguous.final, undefined);
  assert.deepEqual(new Set(ambiguous.candidates?.map((candidate) => candidate.id)), new Set([B, C]));
  await appendFile(f.path(B), jsonl(f.pointer(B, C)));
  const converged = await resolveClaudeCodeContinuation(f.options);
  assert.equal(converged.status, "resolved"); assert.equal(converged.final?.id, C);
  assert.deepEqual(converged.chain.map((step) => step.to), [B, C]);
});

test("real source messages after a handoff invalidate its stale pointer without using timestamps", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B), f.message(A, "Resumed this original conversation", { timestamp: "2020-01-01T00:00:00Z" }));
  await f.write(B, f.message(B));
  const value = await resolveClaudeCodeContinuation(f.options);
  assert.equal(value.status, "unchanged"); assert.equal(value.final?.id, A); assert.deepEqual(value.chain, []);
});

test("an explicit resume time preserves an old branch until a strictly later handoff without changing cold recovery or cache behavior", async (t) => {
  const f = await fixture(t), after = "2026-11-04T09:00:00Z";
  await f.write(A, f.message(A), { ...f.pointer(A, B), timestamp: "2026-11-03T09:00:00Z" }, { ...f.pointer(A, B), timestamp: after });
  await f.write(B, f.message(B));
  assert.equal((await resolveClaudeCodeContinuation(f.options)).final?.id, B, "cold recovery still follows old history");
  const selected = await resolveClaudeCodeContinuation({ ...f.options, after });
  assert.equal(selected.status, "unchanged"); assert.equal(selected.final?.id, A);
  assert.equal((await resolveClaudeCodeContinuation(f.options)).final?.id, B, "an anchored query must not overwrite the cached parse");
  await appendFile(f.path(A), jsonl({ ...f.pointer(A, C), timestamp: "2026-11-04T09:00:00.001Z" }));
  await f.write(C, f.message(C));
  const continued = await resolveClaudeCodeContinuation({ ...f.options, after });
  assert.equal(continued.status, "resolved"); assert.equal(continued.final?.id, C);
  assert.deepEqual(continued.chain.map((step) => step.to), [C]);
});

test("the explicit resume boundary applies to successor files too and untimed active markers fail closed", async (t) => {
  const f = await fixture(t), after = "2026-11-04T09:00:00Z";
  await f.write(A, f.message(A), { ...f.pointer(A, B), timestamp: "2026-11-04T09:01:00Z" });
  await f.write(B, f.message(B), { ...f.pointer(B, C), timestamp: after });
  await f.write(C, f.message(C));
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, after })).final?.id, B);
  assert.equal((await resolveClaudeCodeContinuation(f.options)).final?.id, C);
  await appendFile(f.path(B), jsonl({ type: "continued-in", sessionId: B, continuedInSessionId: D }));
  await f.write(D, f.message(D));
  const unverified = await resolveClaudeCodeContinuation({ ...f.options, after });
  assert.equal(unverified.status, "unresolved"); assert.equal(unverified.final, undefined);
  assert.ok(unverified.issues.some((issue) => issue.code === "missing-continuation-timestamp" && issue.id === B));
  await assert.rejects(resolveClaudeCodeContinuation({ ...f.options, after: "not-a-timestamp" }), /after timestamp/);
});

test("a scoped native startup-only original stays itself, while a startup-only target is never adopted", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A, "startup", { isMeta: true }));
  const original = await resolveClaudeCodeContinuation(f.options);
  assert.equal(original.status, "unchanged"); assert.equal(original.final?.id, A);
  await appendFile(f.path(A), jsonl(f.pointer(A, B)));
  await f.write(B, f.message(B, "startup", { isMeta: true }));
  const target = await resolveClaudeCodeContinuation(f.options);
  assert.equal(target.status, "unresolved"); assert.equal(target.final, undefined);
  await appendFile(f.path(B), jsonl(f.pointer(B, C))); await f.write(C, f.message(C));
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unresolved", "an empty intermediate cannot grant ownership to another transcript");
});

test("initial workspace and exact camel-case native session identity guard the chain while later worktree cwd is allowed", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B.toUpperCase()));
  await f.write(B, f.message(B, "Inherited context", { session_id: A }), f.message(B, "Worktree work", { cwd: join(f.cwd, ".work", "repo") }));
  const valid = await resolveClaudeCodeContinuation(f.options);
  assert.equal(valid.status, "resolved"); assert.equal(valid.final?.id, B);
  for (const extra of [{ cwd: join(f.root, "another-project") }, { isSidechain: true }, { sessionId: C }]) {
    await f.write(B, f.message(B, "Wrong scope", extra));
    const rejected = await resolveClaudeCodeContinuation(f.options);
    assert.equal(rejected.status, "unresolved"); assert.equal(rejected.final, undefined);
  }
  await f.write(B, { type: "user", cwd: f.cwd, message: { content: "Unverified ID" } });
  assert.ok((await resolveClaudeCodeContinuation(f.options)).issues.some((issue) => issue.code === "unverified-session-id"));
});

test("missing, invalid, empty and malformed anchors or targets never silently become a fresh original session", async (t) => {
  const f = await fixture(t);
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "missing-source");
  await f.write(A, f.message(A), f.pointer(A, B));
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unresolved");
  await f.write(B); assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unresolved");
  await writeFile(f.path(B), jsonl(f.message(B)) + '{"type":"user"');
  assert.ok((await resolveClaudeCodeContinuation(f.options)).issues.some((issue) => issue.code === "malformed-record"));
  await f.write(A, f.message(A, "Wrong identity", { sessionId: C }));
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "invalid-source");
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, id: "../../escape" })).status, "invalid-source");
});

test("realpath cannot redirect the exact source or a continuation to a different project", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t), outside = join(f.configDirectory, "projects", "other");
  await mkdir(outside);
  await f.write(A, f.message(A), f.pointer(A, B));
  const target = join(outside, `${B}.jsonl`);
  await writeFile(target, jsonl(f.message(B))); await symlink(target, f.path(B));
  const rejected = await resolveClaudeCodeContinuation(f.options);
  assert.equal(rejected.status, "unresolved"); assert.ok(rejected.issues.some((issue) => issue.code === "target-outside-project"));
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, path: f.path(B) })).status, "invalid-source");
});

test("cycles and hop, file, line or total read bounds produce explicit problems", async (t) => {
  const f = await fixture(t);
  await f.write(A, f.message(A), f.pointer(A, B)); await f.write(B, f.message(B), f.pointer(B, A));
  const cycle = await resolveClaudeCodeContinuation(f.options);
  assert.equal(cycle.status, "unresolved"); assert.ok(cycle.issues.some((issue) => issue.code === "cycle"));
  await f.write(B, f.message(B), f.pointer(B, C)); await f.write(C, f.message(C));
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, maxHops: 1 })).status, "budget-exceeded");
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, maxFileBytes: 20 })).status, "budget-exceeded");
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, maxLineBytes: 20 })).status, "budget-exceeded");
  // A new fixture avoids reusing intentionally warmed metadata in this I/O-budget check.
  const cold = await fixture(t); await cold.write(A, cold.message(A), cold.pointer(A, B)); await cold.write(B, cold.message(B));
  assert.equal((await resolveClaudeCodeContinuation({ ...cold.options, maxTotalBytes: 10 })).status, "budget-exceeded");
});

test("unchanged files reuse bounded metadata and appends invalidate that cache", async (t) => {
  const f = await fixture(t); await f.write(A, f.message(A));
  assert.equal((await resolveClaudeCodeContinuation(f.options)).status, "unchanged");
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, maxTotalBytes: 1 })).status, "unchanged", "cached metadata performs no source-content read");
  await appendFile(f.path(A), jsonl(f.pointer(A, B)));
  await writeFile(f.path(B), JSON.stringify(f.message(B)), "utf8");
  const next = await resolveClaudeCodeContinuation(f.options);
  assert.equal(next.status, "resolved"); assert.equal(next.final?.id, B, "a complete final JSON record is usable even before its newline");
  const abort = new AbortController(); abort.abort();
  assert.equal((await resolveClaudeCodeContinuation({ ...f.options, signal: abort.signal })).final, undefined);
});
