import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionIndexStore } from "../src/session-index-store.js";
import { SESSION_ROLE_ENTRY_TYPE } from "../src/runtime-constants.js";
import { rewriteSessionHeaderCwd } from "../src/session-relocation.js";

const WORKSPACE_A = "/tmp/coilcoil-store-a";
const WORKSPACE_B = "/tmp/coilcoil-store-b";

function line(entry: unknown): string {
  return `${JSON.stringify(entry)}\n`;
}

function makeSession(cwd: string, id: string, text: string, ts: number, extra = ""): string {
  return line({ type: "session", id, cwd, timestamp: new Date(ts).toISOString() })
    + line({
      type: "message",
      id: "m1",
      timestamp: new Date(ts).toISOString(),
      message: { role: "user", content: [{ type: "text", text }], timestamp: ts },
    })
    + extra;
}

test("SessionIndexStore persists index outside sessionDir and reloads across restarts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-index-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  const cachePath = join(root, "agent", "session-index-cache.json");
  mkdirSync(sessionsDir, { recursive: true });

  const chiefExtra = line({
    type: "custom",
    customType: SESSION_ROLE_ENTRY_TYPE,
    data: { version: 1, role: "chief", cwd: WORKSPACE_A },
  }) + line({ type: "session_info", name: "工作区总管" });

  writeFileSync(join(sessionsDir, "a1.jsonl"), makeSession(WORKSPACE_A, "a1", "第一条", 1_700_000_001_000), "utf8");
  writeFileSync(join(sessionsDir, "a2.jsonl"), makeSession(WORKSPACE_A, "a2", "总管", 1_700_000_002_000, chiefExtra), "utf8");
  writeFileSync(join(sessionsDir, "b1.jsonl"), makeSession(WORKSPACE_B, "b1", "另一个项目", 1_700_000_003_000), "utf8");

  const store1 = new SessionIndexStore(sessionsDir, cachePath);
  const firstA = await store1.listForCwd(WORKSPACE_A);
  assert.deepEqual(firstA.map((s) => s.id), ["a2", "a1"]);
  assert.equal(firstA[0]?.role, "chief");
  assert.equal(firstA[0]?.name, "工作区总管");
  store1.flush();

  assert.equal(existsSync(cachePath), true, "cache file should be written to agentDir");
  assert.deepEqual(readdirSync(sessionsDir).sort(), ["a1.jsonl", "a2.jsonl", "b1.jsonl"], "sessionDir must stay clean");

  // Simulate a fresh process restart reading from persisted cache.
  const store2 = new SessionIndexStore(sessionsDir, cachePath);
  const reloadedA = await store2.listForCwd(WORKSPACE_A);
  assert.deepEqual(reloadedA.map((s) => ({ id: s.id, role: s.role, name: s.name, count: s.messageCount })), [
    { id: "a2", role: "chief", name: "工作区总管", count: 1 },
    { id: "a1", role: undefined, name: undefined, count: 1 },
  ]);

  const loadedB = await store2.listForCwd(WORKSPACE_B);
  assert.deepEqual(loadedB.map((s) => s.id), ["b1"]);
});

test("SessionIndexStore incrementally updates changed, deleted, and relocated sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-index-incr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  const cachePath = join(root, "agent", "session-index-cache.json");
  mkdirSync(sessionsDir, { recursive: true });

  const fileA = join(sessionsDir, "a.jsonl");
  const fileB = join(sessionsDir, "b.jsonl");
  writeFileSync(fileA, makeSession(WORKSPACE_A, "a", "旧内容", 1_700_000_001_000), "utf8");
  writeFileSync(fileB, makeSession(WORKSPACE_A, "b", "另一个", 1_700_000_002_000), "utf8");

  const store = new SessionIndexStore(sessionsDir, cachePath);
  const initial = await store.listForCwd(WORKSPACE_A);
  assert.equal(initial.length, 2);

  // Append a rename and a new message to fileA.
  appendFileSync(
    fileA,
    line({ type: "session_info", name: "已重命名" })
      + line({
        type: "message",
        id: "m2",
        timestamp: new Date(1_700_000_010_000).toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "回复" }], timestamp: 1_700_000_010_000 },
      }),
    "utf8",
  );
  const afterAppend = await store.listForCwd(WORKSPACE_A);
  assert.equal(afterAppend[0]?.id, "a");
  assert.equal(afterAppend[0]?.name, "已重命名");
  assert.equal(afterAppend[0]?.messageCount, 2);

  // Relocate fileB from WORKSPACE_A to WORKSPACE_B.
  rewriteSessionHeaderCwd(fileB, WORKSPACE_B);
  assert.deepEqual((await store.listForCwd(WORKSPACE_A)).map((s) => s.id), ["a"]);
  assert.deepEqual((await store.listForCwd(WORKSPACE_B)).map((s) => s.id), ["b"]);

  // Delete fileA.
  rmSync(fileA);
  assert.deepEqual(await store.listForCwd(WORKSPACE_A), []);
});

test("SessionIndexStore tolerates corrupt cache files and concurrent callers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-index-corrupt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  const cachePath = join(root, "session-index-cache.json");
  const fs = await import("node:fs");
  fs.mkdirSync(sessionsDir, { recursive: true });

  writeFileSync(cachePath, "{not valid json", "utf8");
  writeFileSync(join(sessionsDir, "s1.jsonl"), makeSession(WORKSPACE_A, "s1", "并发测试", 1_700_000_005_000), "utf8");
  writeFileSync(join(sessionsDir, "bad.jsonl"), "{broken\n", "utf8");

  const store = new SessionIndexStore(sessionsDir, cachePath);
  const [r1, r2, r3] = await Promise.all([
    store.listForCwd(WORKSPACE_A),
    store.listForCwd(WORKSPACE_A),
    store.listForCwd(WORKSPACE_A),
  ]);
  assert.deepEqual(r1.map((s) => s.id), ["s1"]);
  assert.deepEqual(r2.map((s) => s.id), ["s1"]);
  assert.deepEqual(r3.map((s) => s.id), ["s1"]);
});
