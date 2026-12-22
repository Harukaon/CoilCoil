import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FEATURES } from "@coilcoil/runtime-protocol/feature-catalog";
import { featureUsageEnabled, FeatureUsageStore } from "../src/main/feature-usage";

function directory(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "feature-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "feature-usage");
}

function cells(dir: string, id: string): string[] {
  const line = readFileSync(join(dir, "summary.md"), "utf8").split("\n").find((item) => item.includes(`| ${id} |`));
  assert.ok(line, `${id} is not in the summary`);
  return line.split("|").slice(1, -1).map((cell) => cell.trim());
}

const events = (dir: string): Array<Record<string, unknown>> => readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort()
  .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>));

test("a first run lists every feature with zero uses, small enough for one read", async (t) => {
  const dir = directory(t);
  await new FeatureUsageStore({ dir }).start();
  for (const feature of FEATURES) {
    const [name, , desktop, web, auto] = cells(dir, feature.id);
    assert.equal(name, feature.name);
    assert.deepEqual([desktop, web], feature.actor === "auto" ? ["—", "—"] : ["0", "0"]);
    assert.equal(auto, feature.actor === "user" ? "—" : "0");
  }
  assert.equal(cells(dir, "bubble.ask").at(-1), "已停用");
  // An agent's read stops at 50 KB or 2000 lines.
  assert.ok(statSync(join(dir, "summary.md")).size < 30_000);
});

test("people and the AI are counted apart, and counts survive a restart", async (t) => {
  const dir = directory(t);
  let now = new Date(2026, 0, 5, 9, 0);
  const first = new FeatureUsageStore({ dir, now: () => now });
  first.record("browser.open", "desktop");
  first.record("browser.open", "auto");
  first.record("browser.open", "auto");
  await first.flush();
  now = new Date(2026, 1, 6, 10, 30);
  const second = new FeatureUsageStore({ dir, now: () => now });
  second.record("browser.open", "web");
  await second.flush();
  assert.deepEqual(cells(dir, "browser.open").slice(2, 8), ["1", "1", "2", "2026-01-05 09:00", "2026-02-06 10:30", "2026-01-05 09:00"]);
  assert.match(readFileSync(join(dir, "summary.md"), "utf8"), /统计开始：2026-01-05/);
});

test("only a known id, a time and a source are ever written", async (t) => {
  const dir = directory(t);
  const store = new FeatureUsageStore({ dir });
  for (const value of ["/Users/me/secret.txt", "https://example.com/?q=1", { id: "chat.send", text: "hello" }, undefined, "chat.sendx"]) store.record(value, "web");
  store.record("chat.send", "desktop");
  await store.flush();
  const written = events(dir);
  assert.equal(written.length, 1);
  assert.deepEqual(Object.keys(written[0]!), ["at", "feature", "source"]);
});

test("the web client counts as used once a day", async (t) => {
  const dir = directory(t);
  let now = new Date(2026, 0, 5, 9, 0);
  const store = new FeatureUsageStore({ dir, now: () => now });
  store.record("chat.send", "web");
  store.record("chat.send", "web");
  await store.flush();
  store.record("chat.send", "desktop");
  store.record("chat.send", "web");
  await store.flush();
  assert.equal(cells(dir, "remote.use")[3], "1");
  now = new Date(2026, 0, 6, 9, 0);
  const restarted = new FeatureUsageStore({ dir, now: () => now });
  restarted.record("chat.send", "web");
  await restarted.flush();
  assert.equal(cells(dir, "remote.use")[3], "2");
  assert.equal(cells(dir, "chat.send")[3], "4");
});

test("a directory that cannot be written is reported once and never thrown; uses are kept for later", async (t) => {
  const dir = directory(t);
  writeFileSync(dir, "in the way");
  const errors: unknown[] = [];
  const store = new FeatureUsageStore({ dir, onError: (error) => { errors.push(error); throw new Error("logger broke too"); } });
  await store.start();
  store.record("chat.send", "desktop");
  await store.flush();
  assert.equal(errors.length, 1);
  rmSync(dir);
  await store.flush();
  assert.equal(cells(dir, "chat.send")[2], "1");
});

test("quitting writes what was still in memory, and damaged lines are skipped", async (t) => {
  const dir = directory(t);
  const store = new FeatureUsageStore({ dir, now: () => new Date("2026-01-05T09:00:00Z") });
  await store.start();
  store.record("git.commit", "desktop");
  store.dispose();
  assert.equal(cells(dir, "git.commit")[2], "1");
  const file = join(dir, "events-2026-01.jsonl");
  writeFileSync(file, `${readFileSync(file, "utf8")}{"at":"2026\nnull\n{"at":"x","feature":"git.commit","source":"desktop"}\n`);
  const next = new FeatureUsageStore({ dir });
  await next.start();
  assert.equal(cells(dir, "git.commit")[2], "1");
});

test("a feature added later carries its own start date", async (t) => {
  const dir = directory(t);
  await new FeatureUsageStore({ dir, now: () => new Date(2026, 0, 5) }).start();
  const file = join(dir, "tracking.json");
  const tracking = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  delete tracking["git.sync"];
  writeFileSync(file, JSON.stringify(tracking));
  await new FeatureUsageStore({ dir, now: () => new Date(2026, 4, 1) }).start();
  assert.equal(cells(dir, "git.sync").at(-1), "2026-05-01 起统计");
  assert.equal(cells(dir, "git.commit").at(-1), "");
});

test("development builds and tests never write into the real data directory", () => {
  assert.equal(featureUsageEnabled({ packaged: true, ownDataDirectory: false, requested: false }), true);
  assert.equal(featureUsageEnabled({ packaged: false, ownDataDirectory: false, requested: false }), false);
  assert.equal(featureUsageEnabled({ packaged: false, ownDataDirectory: false, requested: true }), false);
  assert.equal(featureUsageEnabled({ packaged: false, ownDataDirectory: true, requested: false }), false);
  assert.equal(featureUsageEnabled({ packaged: false, ownDataDirectory: true, requested: true }), true);
});

test("recording does not touch the disk on the caller's turn", (t) => {
  const dir = directory(t);
  const store = new FeatureUsageStore({ dir });
  store.record("chat.send", "desktop");
  assert.equal(existsSync(dir), false);
  store.dispose();
});
