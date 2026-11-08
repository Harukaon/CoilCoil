import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import test, { type TestContext } from "node:test";
import { ClaudeCodeOwnedSessions } from "../src/main/claude-code-owned-sessions.ts";
import { isSshClaudeSessionId, sshClaudeSessionId, sshConfigIdentity, validSshTarget } from "../src/main/claude-code-target.ts";
import type { ClaudeCodeSession, ClaudeCodeSshTarget } from "../src/shared/claude-code.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coil-ssh-ownership-"));
  const directory = join(root, "state"), cwd = join(root, "workspace");
  await Promise.all([mkdir(directory), mkdir(cwd)]);
  const registries: ClaudeCodeOwnedSessions[] = [];
  const create = () => { const registry = new ClaudeCodeOwnedSessions(directory); registries.push(registry); return registry; };
  t.after(async () => { for (const registry of registries) registry.flush(); await rm(root, { recursive: true, force: true }); });
  const local = (id = randomUUID()): ClaudeCodeSession => ({
    id, path: `claude-code:${id}`, cwd, title: "Local session", engine: "claude-code", activity: "idle", processStatus: "running",
    createdAt: "2026-11-02T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", messageCount: 2,
  });
  const remote = (hostAlias = "orb", nativeSessionId = randomUUID(), remoteCwd = "/home/remote/project"): ClaudeCodeSession => {
    const id = sshClaudeSessionId(hostAlias, nativeSessionId);
    return { ...local(nativeSessionId), id, path: `claude-code:${id}`, title: `Remote ${hostAlias}`,
      ssh: { hostAlias, remoteCwd }, nativeSessionId };
  };
  return { root, directory, cwd, file: join(directory, "owned-sessions.json"), create, local, remote };
}

test("SSH IDs scope one official UUID by host while preserving a stable local UI path", async (t) => {
  const f = await fixture(t);
  const nativeId = randomUUID(), registry = f.create();
  const first = f.remote("orb", nativeId), second = f.remote("production", nativeId), local = f.local(nativeId);
  const config = join(f.root, "same-path-on-local-and-remote");
  registry.register(first, config, "created");
  registry.register(second, config, "created");
  registry.register(local, config, "created");
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.id, local.id);
  assert.equal(sshClaudeSessionId("orb", nativeId.toUpperCase()), first.id);
  assert.equal(isSshClaudeSessionId(first.id), true);
  assert.equal(isSshClaudeSessionId(local.id), false);
  assert.deepEqual(registry.listSsh(f.cwd).map(entry => entry.id), [first.id, second.id]);
  assert.deepEqual(registry.list(f.cwd, config).map(entry => entry.id), [local.id]);
  assert.equal(registry.get(f.cwd, config, first.id, first.ssh)?.nativeSessionId, nativeId);
  assert.equal(registry.get(f.cwd, config, first.id, second.ssh), undefined);
  assert.equal(registry.get(f.cwd, config, first.id), undefined);
  assert.equal(first.path, `claude-code:${first.id}`);
});

test("SSH ownership includes local workspace, remote working directory and remote config", async (t) => {
  const f = await fixture(t);
  const registry = f.create(), session = f.remote();
  const config = "/home/remote/.claude";
  registry.register(session, config, "created");
  const otherTarget: ClaudeCodeSshTarget = { ...session.ssh!, remoteCwd: "/home/remote/other-project" };
  assert.deepEqual(registry.list(f.cwd, config, otherTarget), []);
  assert.equal(registry.get(f.cwd, config, session.id, otherTarget), undefined);
  assert.equal(registry.get(f.cwd, "/home/remote/other-profile", session.id, session.ssh), undefined);
  assert.deepEqual(registry.listSsh(join(f.root, "other-local-workspace")), []);
  const workspaceAlias = join(f.root, "local-workspace-alias");
  await symlink(f.cwd, workspaceAlias);
  assert.equal(registry.listSsh(workspaceAlias)[0]?.id, session.id, "Local workspaces still use local canonical identity");
});

test("remote config, cwd and transcript paths never resolve through the local filesystem", async (t) => {
  const f = await fixture(t);
  const actual = join(f.root, "local-real-directory"), alias = join(f.root, "path-that-exists-on-both-hosts");
  await mkdir(actual);
  await symlink(actual, alias);
  const registry = f.create(), session = f.remote("orb", randomUUID(), `${alias}/project`);
  const remoteConfig = `${alias}/.claude`, remotePath = `${remoteConfig}/projects/remote/${session.nativeSessionId}.jsonl`;
  registry.register(session, remoteConfig, "created", remotePath);
  const entry = registry.listSsh(f.cwd)[0]!;
  assert.equal(entry.configDirectory, posix.normalize(remoteConfig));
  assert.equal(entry.ssh?.remoteCwd, session.ssh?.remoteCwd);
  assert.equal(entry.path, remotePath);
  assert.notEqual(entry.configDirectory, `${actual}/.claude`);
  assert.equal(sshConfigIdentity(`${remoteConfig}/../.claude/`), `${remoteConfig}/`);
});

test("cached remote inventory does not scan directories or read official histories", async (t) => {
  const f = await fixture(t);
  const registry = f.create(), session = f.remote();
  registry.register(session, "/only-on-the-remote/.claude", "created", "/only-on-the-remote/official.jsonl");
  const read = fs.readFileSync, scan = fs.readdirSync;
  fs.readFileSync = (() => { throw new Error("Unexpected history/config read during cached listing"); }) as typeof read;
  fs.readdirSync = (() => { throw new Error("Unexpected directory scan during cached listing"); }) as typeof scan;
  syncBuiltinESMExports();
  try {
    const listed = registry.listSsh(f.cwd);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.id, session.id);
    listed[0]!.ssh!.hostAlias = "caller-mutated-copy";
    assert.equal(registry.listSsh(f.cwd)[0]!.ssh?.hostAlias, "orb");
  } finally {
    fs.readFileSync = read; fs.readdirSync = scan; syncBuiltinESMExports();
  }
});

test("remote metadata persists across restart without carrying live process state", async (t) => {
  const f = await fixture(t);
  const registry = f.create(), session = f.remote();
  const config = "/home/remote/.claude", remotePath = `${config}/projects/remote/${session.nativeSessionId}.jsonl`;
  registry.register(session, config, "created");
  assert.equal(registry.get(f.cwd, config, session.id, session.ssh)?.hasTranscript, false);
  registry.update({ ...session, title: "Official remote title", messageCount: 9 }, config, remotePath, true);
  registry.flush();
  const stored = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(stored.version, 1);
  assert.equal(stored.sessions[0].processStatus, undefined);
  assert.equal(stored.sessions[0].activity, undefined);
  assert.equal(stored.sessions[0].nativeSessionId, session.nativeSessionId);
  const entry = f.create().get(f.cwd, config, session.id, session.ssh)!;
  assert.equal(entry.title, "Official remote title");
  assert.equal(entry.messageCount, 9);
  assert.deepEqual(entry.ssh, session.ssh);
  assert.equal(entry.hasTranscript, true);
  assert.equal(entry.path, remotePath);
  assert.equal(entry.origin, "created");
});

test("a verified remote transcript remains resumable after later events omit its path", async (t) => {
  const f = await fixture(t);
  const registry = f.create(), session = f.remote();
  const config = "/home/remote/.claude", remotePath = `${config}/projects/remote/${session.nativeSessionId}.jsonl`;
  registry.register(session, config, "created");
  registry.update(session, config, remotePath, true);
  registry.update({ ...session, processStatus: "stopped", activity: "closed" }, config);
  registry.flush();
  const entry = f.create().get(f.cwd, config, session.id, session.ssh)!;
  assert.equal(entry.hasTranscript, true);
  assert.equal(entry.path, remotePath);
  assert.equal(session.path, `claude-code:${session.id}`, "Remote official paths never replace the host-scoped UI path");
});

test("hook transcript path hints do not make a remote placeholder resumable", async (t) => {
  const f = await fixture(t);
  const registry = f.create(), session = f.remote();
  const config = "/home/remote/.claude", remotePath = `${config}/projects/remote/${session.nativeSessionId}.jsonl`;
  registry.register(session, config, "created", remotePath);
  registry.update({ ...session, title: "Title from a hook" }, config, remotePath);
  registry.flush();
  const restarted = f.create();
  assert.equal(restarted.get(f.cwd, config, session.id, session.ssh)?.path, remotePath);
  assert.equal(restarted.get(f.cwd, config, session.id, session.ssh)?.hasTranscript, false);
  restarted.update(session, config, remotePath, true);
  assert.equal(restarted.get(f.cwd, config, session.id, session.ssh)?.hasTranscript, true,
    "Only a supervisor metadata read confirms the transcript exists");
});

test("a local version-1 registry without SSH fields remains compatible with remote additions", async (t) => {
  const f = await fixture(t);
  const local = f.local(), config = join(f.root, "old-local-profile");
  await writeFile(f.file, JSON.stringify({ version: 1, source: "coil", sessions: [{
    id: local.id, cwd: f.cwd, configDirectory: config, source: "coil", origin: "created",
    registeredAt: local.createdAt, hasTranscript: false, title: local.title,
    createdAt: local.createdAt, updatedAt: local.updatedAt, messageCount: local.messageCount,
  }] }));
  const registry = f.create();
  assert.equal(registry.list(f.cwd, config)[0]?.id, local.id);
  assert.deepEqual(registry.listSsh(f.cwd), []);
  const remote = f.remote("orb", local.id);
  registry.register(remote, "/home/remote/.claude", "created");
  const loaded = f.create();
  assert.equal(loaded.list(f.cwd, config)[0]?.id, local.id);
  assert.equal(loaded.listSsh(f.cwd)[0]?.id, remote.id);
});

test("mismatched remote IDs, hosts and malformed targets cannot grant membership", async (t) => {
  const f = await fixture(t);
  const registry = f.create(), session = f.remote();
  const config = "/home/remote/.claude";
  assert.throws(() => registry.register({ ...session, ssh: { ...session.ssh!, hostAlias: "other-host" } }, config, "created"), /登记数据无效/);
  assert.throws(() => registry.register({ ...session, nativeSessionId: randomUUID() }, config, "created"), /登记数据无效/);
  assert.throws(() => registry.register({ ...session, nativeSessionId: undefined }, config, "created"), /登记数据无效/);
  assert.equal(validSshTarget({ hostAlias: "-oProxyCommand=bad", remoteCwd: "/work" }), false);
  assert.equal(validSshTarget({ hostAlias: "orb", remoteCwd: "/work\0other" }), false);
  assert.throws(() => sshConfigIdentity("relative/profile"), /配置目录/);
  assert.throws(() => sshClaudeSessionId("orb", "not-a-uuid"), /会话 ID/);
  assert.deepEqual(registry.listSsh(f.cwd), []);
});
