import assert from "node:assert/strict";
import { execFile, spawn as spawnChild } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { spawn, type IPty } from "node-pty";
import { createOwnedPtyProcessTree } from "../src/main/owned-pty-process-tree";

const unix = { skip: process.platform === "win32", timeout: 15_000 };
const run = promisify(execFile);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function alive(pid: number): Promise<boolean> {
  try {
    const { stdout } = await run("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 1_000 });
    return Boolean(stdout.trim()) && !stdout.includes("Z");
  } catch (error) { if ((error as { code?: number }).code === 1) return false; throw error; }
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) { if (await condition()) return; await sleep(15); }
  assert.ok(await condition(), "isolated process fixture reached its expected state");
}

async function tree(t: test.TestContext, stubborn: boolean, detached = true) {
  const root = await mkdtemp(join(tmpdir(), "coil-owned-pty-"));
  const pidFile = join(root, "child.pid");
  const childCode = `${stubborn ? "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});" : ""}setInterval(()=>{},1000);`;
  const code = `const fs=require('node:fs'),cp=require('node:child_process');`
    + `const child=cp.spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{detached:${detached},stdio:'ignore'});child.unref();`
    + `fs.writeFileSync(process.argv[1],String(child.pid));`
    + `process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),40));setInterval(()=>{},1000);console.log('ready');`;
  const startedAt = Date.now();
  const pty = spawn(process.execPath, ["-e", code, pidFile], { cwd: root, env: process.env as Record<string, string>, name: "xterm", cols: 80, rows: 24 });
  let exited = false;
  const owned = createOwnedPtyProcessTree({ pid: pty.pid, startedAt });
  pty.onData(() => undefined);
  pty.onExit(() => { exited = true; owned.markExited(); });
  let childPid = 0;
  t.after(async () => {
    owned.dispose();
    if (!exited) { try { pty.kill("SIGKILL"); } catch {} }
    if (childPid) { try { process.kill(childPid, "SIGKILL"); } catch {} }
    await rm(root, { recursive: true, force: true });
  });
  await waitFor(async () => {
    try { childPid = Number(await readFile(pidFile, "utf8")); return childPid > 1; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  });
  await owned.ready;
  // Ensure the child installed its signal listener before testing escalation.
  await sleep(150);
  return { pty, owned, childPid, exited: () => exited };
}

test("closing a PTY terminates its detached child and escalates only the stubborn process", unix, async (t) => {
  const unrelated = spawnChild(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  t.after(() => { unrelated.kill("SIGKILL"); });
  const f = await tree(t, true);
  const report = await f.owned.stop({ graceMs: 250, killMs: 750 });
  assert.equal(report.verified, true, JSON.stringify(report));
  assert.deepEqual(report.residualPids, []);
  assert.ok(report.targetedPids.includes(f.pty.pid));
  assert.ok(report.targetedPids.includes(f.childPid));
  assert.ok(report.killedPids.includes(f.childPid));
  assert.ok(!report.targetedPids.includes(unrelated.pid!));
  assert.equal(await alive(unrelated.pid!), true, "another child of the application is never part of the PTY tree");
  await waitFor(f.exited);
  assert.equal(await alive(f.childPid), false);
});

test("cooperative PTY descendants finish with TERM and repeated cleanup is idempotent", unix, async (t) => {
  const f = await tree(t, false);
  const first = f.owned.stop({ graceMs: 500, killMs: 750 });
  const second = f.owned.stop({ graceMs: 500, killMs: 750 });
  assert.equal(first, second);
  const report = await first;
  assert.equal(report.verified, true, JSON.stringify(report));
  assert.deepEqual(report.residualPids, []);
  assert.deepEqual(report.killedPids, []);
  await waitFor(f.exited);
  assert.equal(await alive(f.childPid), false);
});

test("a stubborn child sharing the PTY is cleaned after its session leader exits", unix, async (t) => {
  const f = await tree(t, true, false);
  const report = await f.owned.stop({ graceMs: 250, killMs: 750 });
  assert.equal(report.verified, true, JSON.stringify(report));
  assert.deepEqual(report.residualPids, []);
  assert.equal(await alive(f.childPid), false);
});

test("tracked detached descendants are cleaned even after the PTY has already exited", unix, async (t) => {
  const f = await tree(t, true);
  await sleep(1_100);
  process.kill(f.pty.pid, "SIGTERM");
  await waitFor(f.exited);
  assert.equal(await alive(f.childPid), true);
  const report = await f.owned.stop({ graceMs: 150, killMs: 750 });
  assert.equal(report.verified, true, JSON.stringify(report));
  assert.ok(report.killedPids.includes(f.childPid));
  assert.equal(await alive(f.childPid), false);
});

test("a PID with the wrong creation generation is refused without signaling it", unix, async (t) => {
  let pty: IPty | undefined;
  let exited = false;
  pty = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);console.log('ready')"], {
    cwd: tmpdir(), env: process.env as Record<string, string>, name: "xterm", cols: 80, rows: 24,
  });
  pty.onData(() => undefined);
  pty.onExit(() => { exited = true; });
  const owned = createOwnedPtyProcessTree({ pid: pty.pid, startedAt: Date.now() - 60_000 });
  t.after(() => { owned.dispose(); if (!exited) pty!.kill("SIGKILL"); });
  await owned.ready;
  const report = await owned.stop({ graceMs: 0, killMs: 0 });
  assert.equal(report.verified, false);
  assert.ok(report.unverifiedPids.includes(pty.pid));
  assert.deepEqual(report.targetedPids, []);
  assert.equal(await alive(pty.pid), true);
  assert.equal(exited, false);
});
