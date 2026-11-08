import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ClaudeCodeOwnedSessions } from "../src/main/claude-code-owned-sessions.ts";
import type { ClaudeCodeSession } from "../src/shared/claude-code.ts";

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coil-claude-owned-"));
  const directory = join(root, "state");
  const cwd = join(root, "workspace");
  const config = join(root, "config");
  await Promise.all([mkdir(directory), mkdir(cwd), mkdir(config)]);
  const registries: ClaudeCodeOwnedSessions[] = [];
  const create = () => { const value = new ClaudeCodeOwnedSessions(directory); registries.push(value); return value; };
  context.after(async () => { for (const registry of registries) registry.flush(); await rm(root, { recursive: true, force: true }); });
  const session = (id = randomUUID()): ClaudeCodeSession => ({
    id, path: `claude-code:${id}`, cwd, title: "Coil session", engine: "claude-code", processStatus: "running", activity: "starting",
    createdAt: "2026-11-02T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", messageCount: 0,
  });
  return { root, directory, cwd, config, create, session, file: join(directory, "owned-sessions.json") };
}

test("new ownership is atomically durable before title updates and survives official transcript discovery", async (context) => {
  const f = await fixture(context);
  const registry = f.create();
  const session = f.session();
  const expected = join(f.config, "projects", "workspace", `${session.id}.jsonl`);
  registry.register(session, f.config, "created", expected);
  const initial = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(initial.version, 1);
  assert.equal(initial.source, "coil");
  assert.equal(initial.sessions[0].source, "coil");
  assert.equal(initial.sessions[0].path, expected);
  assert.equal(initial.sessions[0].hasTranscript, false);
  const tokenUsage = { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 };
  registry.update({ ...session, path: expected, title: "Official title", messageCount: 4, tokenUsage, requestCount: 2 }, f.config);
  registry.flush();
  const loaded = f.create().list(f.cwd, f.config);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]!.title, "Official title");
  assert.equal(loaded[0]!.hasTranscript, true);
  assert.equal(loaded[0]!.origin, "created");
  assert.deepEqual(loaded[0]!.tokenUsage, tokenUsage);
  assert.equal(loaded[0]!.requestCount, 2);
  assert.equal(loaded[0]!.registeredAt, initial.sessions[0].registeredAt);
});

test("compact continuation atomically replaces Coil membership while both native transcripts remain intact", async (context) => {
  const f = await fixture(context), registry = f.create();
  const first = { ...f.session(), path: join(f.root, "original.jsonl") };
  const second = { ...first, id: randomUUID(), path: join(f.root, "compacted.jsonl") };
  await writeFile(first.path, "original native transcript");
  await writeFile(second.path, "compacted native transcript");
  registry.register(first, f.config, "created", first.path);
  const registeredAt = registry.list(f.cwd, f.config)[0]!.registeredAt;
  registry.replace(first, second, f.config, second.path);
  assert.deepEqual(registry.list(f.cwd, f.config).map((entry) => entry.id), [second.id]);
  const restarted = f.create().list(f.cwd, f.config);
  assert.deepEqual(restarted.map((entry) => entry.id), [second.id]);
  assert.equal(restarted[0]!.registeredAt, registeredAt);
  assert.equal(restarted[0]!.title, first.title);
  assert.equal(await readFile(first.path, "utf8"), "original native transcript");
  assert.equal(await readFile(second.path, "utf8"), "compacted native transcript");
});

test("a failed compact membership replacement rolls back memory and leaves the previous durable entry", async (context) => {
  const f = await fixture(context), registry = f.create(), first = f.session(), second = f.session();
  registry.register(first, f.config, "created");
  await mkdir(`${f.file}.tmp`);
  try {
    assert.throws(() => registry.replace(first, second, f.config));
    assert.deepEqual(registry.list(f.cwd, f.config).map((entry) => entry.id), [first.id]);
    assert.deepEqual(f.create().list(f.cwd, f.config).map((entry) => entry.id), [first.id]);
  } finally { await rm(`${f.file}.tmp`, { recursive: true, force: true }); }
});

test("invalid saved usage cannot reintroduce malformed totals into the sidebar", async (context) => {
  const f = await fixture(context);
  const registry = f.create();
  const session = f.session();
  assert.throws(() => registry.register({ ...session, tokenUsage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 99 } }, f.config, "created"), /登记数据无效/);
  assert.throws(() => registry.register({ ...session, requestCount: -1 }, f.config, "created"), /登记数据无效/);
  registry.register(session, f.config, "created");
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  saved.sessions[0].tokenUsage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: "3" };
  await writeFile(f.file, JSON.stringify(saved));
  assert.throws(() => new ClaudeCodeOwnedSessions(f.directory), /无效会话/);
});

test("membership is scoped by canonical workspace and official configuration directory", async (context) => {
  const f = await fixture(context);
  const registry = f.create();
  const session = f.session();
  registry.register(session, f.config, "created");
  const alias = join(f.root, "workspace-alias");
  await symlink(f.cwd, alias);
  assert.equal(registry.list(alias, f.config)[0]!.id, session.id);
  assert.deepEqual(registry.list(f.cwd, join(f.root, "different-config")), []);
  assert.deepEqual(registry.list(join(f.root, "different-workspace"), f.config), []);
  assert.throws(() => registry.update(f.session(), f.config), /未由 Coil 登记/);
});

test("legacy migration uses only Coil-written placeholders and never official paths or external markers", async (context) => {
  const f = await fixture(context);
  const placeholder = f.session();
  const official = { ...f.session(), path: join(f.root, "external.jsonl") };
  const external = { ...f.session(), engine: "some-other-client" };
  const legacy = JSON.stringify([placeholder, official, external]);
  const legacyFile = join(f.directory, "sessions.json");
  await writeFile(legacyFile, legacy);
  const registry = f.create();
  registry.migrateLegacy(f.config);
  assert.deepEqual(registry.list(f.cwd, f.config).map((entry) => entry.id), [placeholder.id]);
  assert.equal(registry.list(f.cwd, f.config)[0]!.origin, "legacy-placeholder");
  assert.equal(await readFile(legacyFile, "utf8"), legacy, "migration changed its legacy source");
  const loaded = f.create();
  loaded.migrateLegacy(join(f.root, "another-config"));
  assert.deepEqual(loaded.list(f.cwd, join(f.root, "another-config")), []);
});

test("ownership is never evicted when the registry grows past the former 1000-placeholder cache", async (context) => {
  const f = await fixture(context);
  const seed = Array.from({ length: 1_005 }, () => ({
    ...f.session(), configDirectory: f.config, source: "coil", origin: "created",
    registeredAt: "2026-11-02T00:00:00.000Z", path: undefined, hasTranscript: false,
  }));
  await writeFile(f.file, JSON.stringify({ version: 1, source: "coil", sessions: seed }));
  const registry = f.create();
  registry.register(f.session(), f.config, "created");
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.sessions.length, 1_006);
  assert.equal(saved.sessions.some((entry: { id: string }) => entry.id === seed[0]!.id), true);
});

test("an established transcript stays established even when a later hook only has a placeholder", async (context) => {
  const f = await fixture(context);
  const registry = f.create();
  const session = f.session();
  const path = join(f.root, `${session.id}.jsonl`);
  registry.register(session, f.config, "created");
  registry.update({ ...session, path }, f.config);
  registry.update(session, f.config);
  registry.flush();
  const loaded = f.create().get(f.cwd, f.config, session.id)!;
  assert.equal(loaded.hasTranscript, true);
  assert.equal(loaded.path, path);
});

test("removing Coil membership is durable, workspace-scoped, and preserves the official transcript", async (context) => {
  const f = await fixture(context);
  const registry = f.create();
  const session = f.session();
  const path = join(f.config, `${session.id}.jsonl`);
  const transcript = '{"type":"assistant","message":"preserve me"}\n';
  await writeFile(path, transcript);
  registry.register({ ...session, path }, f.config, "created");
  registry.update({ ...session, path, title: "queued metadata update" }, f.config);
  const otherCwd = join(f.root, "other-workspace");
  registry.register({ ...session, cwd: otherCwd }, f.config, "created");

  registry.remove(f.cwd, session.id);
  registry.flush();
  const loaded = f.create();
  assert.deepEqual(loaded.list(f.cwd, f.config), []);
  assert.equal(loaded.list(otherCwd, f.config).length, 1);
  assert.equal(await readFile(path, "utf8"), transcript);
  assert.throws(() => registry.update(session, f.config), /未由 Coil 登记/);
  registry.remove(f.cwd, session.id); // repeated deletes are harmless
});
