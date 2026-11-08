import assert from "node:assert/strict";
import test from "node:test";
import { ClaudeCodeSelectionController } from "../src/renderer/src/features/claude-code/claudeCodeSessions.ts";
import type { ClaudeCodeTerminalSnapshot } from "../src/shared/claude-code.ts";

test("deleting a session during open discards its late snapshot and deletes after launch settles", async () => {
  let release!: (snapshot: ClaudeCodeTerminalSnapshot) => void;
  let started!: () => void;
  const opened = new Promise<void>((resolve) => { started = resolve; });
  const pending = new Promise<ClaudeCodeTerminalSnapshot>((resolve) => { release = resolve; });
  const calls: string[] = [];
  const controller = new ClaudeCodeSelectionController({
    openClaudeCodeSession: async () => { calls.push("open"); started(); return pending; },
    deactivateClaudeCodeSession: async () => { calls.push("deactivate"); },
    deleteClaudeCodeSession: async (cwd, id) => { calls.push(`delete:${cwd}:${id}`); },
  });
  const opening = controller.open("/project", "a");
  await opened;
  const deleting = controller.remove("/project", "a", true);
  release({ session: { id: "a" } } as ClaudeCodeTerminalSnapshot);
  assert.equal(await opening, undefined);
  await deleting;
  assert.deepEqual(calls, ["open", "delete:/project:a"]);
});

test("deleting an unselected history item leaves an unrelated pending selection valid", async () => {
  const snapshot = { session: { id: "active" } } as ClaudeCodeTerminalSnapshot;
  const calls: string[] = [];
  const controller = new ClaudeCodeSelectionController({
    openClaudeCodeSession: async () => snapshot,
    deactivateClaudeCodeSession: async () => {},
    deleteClaudeCodeSession: async (_cwd, id) => { calls.push(id); },
  });
  const opening = controller.open("/project", "active");
  const deleting = controller.remove("/project", "other", false);
  assert.equal(await opening, snapshot);
  await deleting;
  assert.deepEqual(calls, ["other"]);
});
