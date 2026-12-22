import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { FEATURES, isFeatureId } from "@coilcoil/runtime-protocol/feature-catalog";
import { markEmbeddedClient, isEmbeddedClient } from "../src/main/embedded-client";
import { buildSlashMenuItems } from "../src/renderer/src/features/composer/useSlashSkills";
import { promptFeatures } from "../src/renderer/src/features/conversation/promptFeatures";
import { SETTINGS_FEATURES } from "../src/renderer/src/features/settings/settingsFeatures";

const root = join(import.meta.dirname, "../../..");

function sources(directory: string): string[] {
  return readdirSync(join(root, directory), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => readFileSync(join(root, directory, name), "utf8"));
}

const userCode = sources("apps/desktop/src").join("\n");
const aiCode = [
  readFileSync(join(root, "packages/workflow/extensions/feature-usage.ts"), "utf8"),
  readFileSync(join(root, "packages/workflow/extensions/project-memory.ts"), "utf8"),
].join("\n");

test("every feature is recorded somewhere, by whoever can trigger it", () => {
  for (const feature of FEATURES) {
    if (feature.disabled) continue;
    const quoted = `"${feature.id}"`;
    if (feature.actor !== "auto") assert.ok(userCode.includes(quoted), `${feature.id}: nothing records a person using it`);
    if (feature.actor !== "user") assert.ok(aiCode.includes(quoted), `${feature.id}: nothing records the AI using it`);
  }
});

test("the reporting extension only names features that exist and that the AI can trigger", () => {
  const ids = [...aiCode.matchAll(/"([a-z]+\.[a-z-]+)"/g)].map((match) => match[1]!).filter((id) => !id.endsWith(".ts") && !id.endsWith(".md"));
  assert.ok(ids.length > 30);
  for (const id of ids) {
    assert.ok(isFeatureId(id), `${id} is not in the catalog`);
    assert.notEqual(FEATURES.find((feature) => feature.id === id)!.actor, "user", `${id} is listed as person-only`);
  }
});

const message = { created: false, chief: false, images: false, unrestricted: false };

test("every slash menu entry leads to a counted feature", () => {
  const skill = { name: "pdf", description: "", filePath: "/x/SKILL.md" } as Parameters<typeof buildSlashMenuItems>[0][number];
  const server = { name: "github", scope: "global", transport: "stdio", command: "x" } as Parameters<typeof buildSlashMenuItems>[1][number];
  for (const item of buildSlashMenuItems([skill], [server])) {
    if (item.openSettings) assert.ok(SETTINGS_FEATURES[item.openSettings]);
    else {
      const used = promptFeatures(`${item.insert!.trim()}${item.id === "command:goal" ? " ship it" : ""}`, message).filter((id) => id !== "chat.send");
      assert.equal(used.length, 1, `${item.title} is not counted; add it to promptFeatures`);
    }
  }
});

test("messages are counted by what they do", () => {
  assert.deepEqual(promptFeatures("hello", message), ["chat.send"]);
  assert.deepEqual(promptFeatures("hello", { ...message, created: true, unrestricted: true, images: true }), ["chat.new", "chat.unrestricted", "chat.send", "chat.image"]);
  assert.deepEqual(promptFeatures("hello", { ...message, chief: true }), ["chief.send"]);
  assert.deepEqual(promptFeatures("/goal stop", message), []);
  assert.deepEqual(promptFeatures("/goal 停止服务并重启", message), ["goal.run"]);
  assert.deepEqual(promptFeatures("/compact keep names", message), ["chat.compact"]);
  assert.deepEqual(promptFeatures("看 /a/b 里的 /skill:pdf", message), ["chat.send", "skills.use"]);
  assert.deepEqual(promptFeatures("/fast on", message), ["chat.fast"]);
});

test("only the web client's own socket is marked, and only our mark is believed", () => {
  const mark = (url?: string): Record<string, string> => { const headers = {}; markEmbeddedClient(url, headers); return headers; };
  assert.equal(isEmbeddedClient(mark("ws://127.0.0.1:7788/__remote/ws")), true);
  for (const url of ["https://example.com/", "http://127.0.0.1:7788/", "not a url", undefined]) assert.deepEqual(mark(url), {});
  assert.equal(isEmbeddedClient({ "x-spark-embedded-client": "1" }), false);
  assert.equal(isEmbeddedClient({}), false);
});
