import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RuntimeCommand, SaveSubagentProfileInput, SubagentProfilesSnapshot } from "@coilcoil/runtime-protocol";
import { RuntimeServer } from "../src/index.js";

test("subagent settings work before a first session and with a retired runtime id", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-subagent-settings-"));
  const cwd = join(root, "project");
  const sessionDir = join(root, "sessions");
  const server = new RuntimeServer({
    agentDir: join(root, "agent"),
    sessionDir,
    workflowDir: join(import.meta.dirname, "../../workflow"),
  }, () => undefined);
  t.after(async () => {
    await server.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const request = async (command: RuntimeCommand, runtimeId?: string) => {
    const response = await server.handle({ id: command.type, command, runtimeId });
    assert.equal(response.ok, true, response.error);
    return response.result;
  };

  const input: SaveSubagentProfileInput = {
    name: "ui-checker", scope: "project", description: "Checks screens",
    tools: ["read"], systemPrompt: "Check the screen.", worktree: false,
  };
  await request({ type: "save_subagent_profile", input, cwd });
  await request({ type: "save_subagent_configuration", input: { models: { worker: "mock/code", "ui-checker": "mock/ui" } } });
  const list = await request({ type: "list_subagent_profiles", cwd }, "retired") as SubagentProfilesSnapshot;
  assert.ok(list.profiles.some((profile) => profile.name === input.name && profile.source === "project"));
  const global = await request({ type: "list_subagent_profiles" }) as SubagentProfilesSnapshot;
  assert.ok(!global.profiles.some((profile) => profile.name === input.name));
  assert.deepEqual(await request({ type: "get_subagent_configuration" }, "retired"), {
    models: { worker: "mock/code", "ui-checker": "mock/ui" },
  });
  await request({ type: "delete_subagent_profile", name: input.name, scope: input.scope, cwd }, "retired");
  assert.deepEqual(await request({ type: "get_subagent_configuration" }), { models: { worker: "mock/code" } });
  assert.deepEqual(readdirSync(sessionDir), []);
});
