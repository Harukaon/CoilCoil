import assert from "node:assert/strict";
import test from "node:test";
import type { ClaudeCodeSession, ClaudeCodeTerminalSnapshot } from "../src/shared/claude-code.ts";
import { ClaudeCodeStream } from "../src/renderer/src/features/claude-code/claudeCodeStream.ts";
import { ClaudeCodeSelectionController, mergeClaudeCodeSessions } from "../src/renderer/src/features/claude-code/claudeCodeSessions.ts";

const session = (id: string): ClaudeCodeSession => ({ id, path: `/claude/${id}.jsonl`, cwd: "/project", title: id,
  engine: "claude-code", activity: "idle", processStatus: "running", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", messageCount: 1 });
const snapshot = (id: string): ClaudeCodeTerminalSnapshot => ({ session: session(id), generation: `generation-${id}`,
  sequence: 0, output: "", status: "running" });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function streamFixture() {
  let output = "";
  let resets = 0;
  let resyncs = 0;
  const stream = new ClaudeCodeStream({ write: (data) => { output += data; }, reset: () => { output = ""; resets += 1; } }, () => { resyncs += 1; });
  return { stream, output: () => output, resets: () => resets, resyncs: () => resyncs };
}

test("native output received before the snapshot is merged once in sequence order", () => {
  const h = streamFixture();
  h.stream.data({ sessionId: "a", generation: "g", sequence: 2, data: "B" });
  h.stream.data({ sessionId: "a", generation: "g", sequence: 3, data: "C" });
  h.stream.snapshot({ generation: "g", sequence: 2, output: "AB" });
  assert.equal(h.output(), "ABC");
  h.stream.data({ sessionId: "a", generation: "g", sequence: 3, data: "C" });
  h.stream.snapshot({ generation: "g", sequence: 2, output: "AB" });
  assert.equal(h.output(), "ABC");
  assert.equal(h.resets(), 1, "old snapshots and duplicate events do not reset scrollback");
});

test("gaps are repaired with a snapshot without rendering later bytes out of order", () => {
  const h = streamFixture();
  h.stream.snapshot({ generation: "g", sequence: 1, output: "A" });
  h.stream.data({ sessionId: "a", generation: "g", sequence: 3, data: "C" });
  assert.equal(h.output(), "A");
  assert.equal(h.resyncs(), 1);
  h.stream.snapshot({ generation: "g", sequence: 2, output: "AB" });
  assert.equal(h.output(), "ABC");
});

test("resuming a new process generation drops old process output and snapshots", () => {
  const h = streamFixture();
  h.stream.snapshot({ generation: "old", sequence: 8, output: "old" });
  h.stream.data({ sessionId: "a", generation: "new", sequence: 2, data: "B" });
  h.stream.snapshot({ generation: "new", sequence: 1, output: "A" });
  h.stream.data({ sessionId: "a", generation: "old", sequence: 9, data: "stale" });
  h.stream.snapshot({ generation: "old", sequence: 10, output: "stale snapshot" });
  assert.equal(h.output(), "AB");
  assert.equal(h.resets(), 2);
});

test("normal incremental output does not reset the terminal when the user is scrolling", () => {
  const h = streamFixture();
  h.stream.snapshot({ generation: "g", sequence: 0, output: "" });
  for (let sequence = 1; sequence <= 2_000; sequence++) h.stream.data({ sessionId: "a", generation: "g", sequence, data: "x" });
  assert.equal(h.output().length, 2_000);
  assert.equal(h.resets(), 1);
  assert.equal(h.resyncs(), 0);
});

test("rapid native selections skip superseded opens and delegate native switching atomically to main", async () => {
  const calls: string[] = [];
  const controller = new ClaudeCodeSelectionController({
    deactivateClaudeCodeSession: async () => { calls.push("deactivate"); },
    openClaudeCodeSession: async (_cwd, id) => { calls.push(`open:${id}`); return snapshot(id!); },
  });
  const first = controller.open("/project", "first");
  const second = controller.open("/project", "second");
  assert.equal(await first, undefined);
  assert.equal((await second)?.session.id, "second");
  assert.deepEqual(calls, ["open:second"]);
});

test("switching to Coil during an in-flight open discards its result and deactivates it afterward", async () => {
  const pending = deferred<ClaudeCodeTerminalSnapshot>();
  const started = deferred<void>();
  const calls: string[] = [];
  const controller = new ClaudeCodeSelectionController({
    deactivateClaudeCodeSession: async () => { calls.push("deactivate"); },
    openClaudeCodeSession: async () => { calls.push("open"); started.resolve(); return pending.promise; },
  });
  const opened = controller.open("/project", "first");
  await started.promise;
  const left = controller.deactivate();
  pending.resolve(snapshot("first"));
  assert.equal(await opened, undefined);
  await left;
  assert.deepEqual(calls, ["open", "deactivate"]);
});

test("reselecting the same idle native session never deactivates its existing process", async () => {
  let deactivations = 0;
  let opens = 0;
  const controller = new ClaudeCodeSelectionController({
    deactivateClaudeCodeSession: async () => { deactivations += 1; },
    openClaudeCodeSession: async (_cwd, id) => { opens += 1; return snapshot(id!); },
  });
  await controller.open("/project", "same");
  await controller.open("/project", "same");
  assert.equal(opens, 2);
  assert.equal(deactivations, 0);
});

test("a failed launch does not block opening the next native session", async () => {
  let first = true;
  const controller = new ClaudeCodeSelectionController({
    deactivateClaudeCodeSession: async () => {},
    openClaudeCodeSession: async (_cwd, id) => { if (first) { first = false; throw new Error("launch failed"); } return snapshot(id!); },
  });
  await assert.rejects(controller.open("/project", "first"), /launch failed/);
  assert.equal((await controller.open("/project", "second"))?.session.id, "second");
});

test("native and Coil histories stay distinct and native title changes replace their own projection", () => {
  const coil = { ...session("same-id"), engine: undefined, path: "/coil/same-id.jsonl", title: "Coil" };
  const native = session("same-id");
  const merged = mergeClaudeCodeSessions([coil, { ...native, title: "old" }], [{ ...native, title: "official renamed title" }]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((item) => item.engine === "claude-code")?.title, "official renamed title");
  assert.equal(merged.find((item) => !item.engine)?.title, "Coil");
});

test("SSH creation forwards its target while resume keeps the host-scoped session identity", async () => {
  const target = { hostAlias: "orb-work", remoteCwd: "~/project with spaces" };
  const id = "ssh:orb-work:remote-session";
  const calls: unknown[][] = [];
  const controller = new ClaudeCodeSelectionController({
    deactivateClaudeCodeSession: async () => {},
    openClaudeCodeSession: async (cwd, sessionId, ssh) => {
      calls.push([cwd, sessionId, ssh]);
      return { ...snapshot(id), session: { ...session(id), ssh: target } };
    },
  });
  assert.equal((await controller.open("/local/group", undefined, target))?.session.id, id);
  assert.equal((await controller.open("/local/group", id))?.session.id, id);
  assert.deepEqual(calls, [["/local/group", undefined, target], ["/local/group", id, undefined]]);
});
