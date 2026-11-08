import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverClaudeCode } from "../src/main/claude-code-discovery";

const unix = { skip: process.platform === "win32" };
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

async function fixture(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "coil-claude-discovery-"));
  const bin = join(home, "bin with ' quotes $chars");
  await mkdir(bin);
  t.after(() => rm(home, { recursive: true, force: true }));
  const executable = join(bin, "claude");
  const log = join(home, "argv");
  await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' "$@" > ${quote(log)}\nprintf '2.1.314 (Claude Code)\\n'\n`, { mode: 0o755 });
  return { home, bin, executable, log, options: { homeDir: home, shell: false as const, env: { PATH: bin }, knownExecutables: [], timeoutMs: 10_000 } };
}

test("discovery uses argv to inspect a PATH installation without invoking a model", unix, async (t) => {
  const f = await fixture(t);
  const result = await discoverClaudeCode(f.options);
  assert.deepEqual(result.availability, { available: true, executable: f.executable, version: "2.1.314" });
  assert.equal(await readFile(f.log, "utf8"), "--version\n");
  assert.equal(result.installation?.configDirectory, join(f.home, ".claude"));
  assert.equal(Object.hasOwn(result.installation!.env, "CLAUDE_CONFIG_DIR"), false,
    "Discovering the default transcript directory must not change Claude's global config or Keychain identity");
});

test("an ordinary login shell preserves the default global config and credential namespace", unix, async (t) => {
  const f = await fixture(t);
  const shell = join(f.home, "shell-default-config");
  await writeFile(shell, `#!/bin/sh\nprintf '\\0COIL_CLAUDE_ENV\\0%s\\0\\0' ${quote(f.bin)}\n`, { mode: 0o755 });
  const result = await discoverClaudeCode({ ...f.options, shell, env: { PATH: "", HOME: f.home } });
  assert.equal(result.installation?.configDirectory, join(f.home, ".claude"));
  assert.equal(result.installation?.env.HOME, f.home);
  assert.equal(Object.hasOwn(result.installation!.env, "CLAUDE_CONFIG_DIR"), false);
});

test("explicitly selecting the default-looking directory remains an explicit user profile", unix, async (t) => {
  const f = await fixture(t);
  const config = join(f.home, ".claude");
  const result = await discoverClaudeCode({ ...f.options, env: { PATH: f.bin, CLAUDE_CONFIG_DIR: config } });
  assert.equal(result.installation?.configDirectory, config);
  assert.equal(result.installation?.env.CLAUDE_CONFIG_DIR, config,
    "A user-selected profile is authoritative even when it has the default transcript-directory path");
});

test("a GUI launch discovers login-shell PATH and the same official config directory", unix, async (t) => {
  const f = await fixture(t);
  const shell = join(f.home, "shell");
  const config = join(f.home, "work account");
  await writeFile(shell, `#!/bin/sh\nprintf 'shell startup notice\\n\\0COIL_CLAUDE_ENV\\0%s\\0%s\\0' ${quote(f.bin)} ${quote(config)}\n`, { mode: 0o755 });
  const result = await discoverClaudeCode({ ...f.options, shell, env: { PATH: "" } });
  assert.equal(result.installation?.executable, f.executable);
  assert.equal(result.installation?.configDirectory, config);
  assert.equal(result.installation?.env.CLAUDE_CONFIG_DIR, config);
  assert.equal(result.installation?.env.PATH, f.bin);
});

test("explicit configured installation never falls back to another PATH executable", unix, async (t) => {
  const f = await fixture(t);
  const result = await discoverClaudeCode({ ...f.options, env: { PATH: f.bin, COILCOIL_CLAUDE_EXECUTABLE: join(f.home, "missing") } });
  assert.equal(result.availability.available, false);
  await assert.rejects(readFile(f.log), { code: "ENOENT" });
  const relative = await discoverClaudeCode({ ...f.options, executable: "claude" });
  assert.equal(relative.availability.available, false);
  assert.match(relative.availability.reason!, /绝对路径/);
});

test("version probes are bounded and unrelated claude programs are rejected", unix, async (t) => {
  const f = await fixture(t);
  await writeFile(f.executable, "#!/bin/sh\nprintf 'Some other CLI 1.0.0\\n'\n", { mode: 0o755 });
  assert.equal((await discoverClaudeCode({ ...f.options, executable: f.executable })).availability.available, false);
  await writeFile(f.executable, "#!/bin/sh\nexec /bin/sleep 5\n", { mode: 0o755 });
  const start = Date.now();
  assert.equal((await discoverClaudeCode({ ...f.options, executable: f.executable, timeoutMs: 30 })).availability.available, false);
  assert.ok(Date.now() - start < 1_000);
});

test("a broken login shell still allows an explicitly selected official installation", unix, async (t) => {
  const f = await fixture(t);
  const result = await discoverClaudeCode({ ...f.options, shell: join(f.home, "missing-shell"), executable: f.executable,
    env: { CLAUDE_CONFIG_DIR: join(f.home, "profile-two") } });
  assert.equal(result.availability.available, true);
  assert.equal(result.installation?.configDirectory, join(f.home, "profile-two"));
});
