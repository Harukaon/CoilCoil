import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeEvent } from "@coilcoil/runtime-protocol";
import { monitorElapsed } from "../src/renderer/src/features/activity/monitorPresentation";
import { nextSessionActivity, type SessionActivityState } from "../src/renderer/src/features/workspaces/sessionActivity";
import { conversationStatusKind, unreadConversationCount } from "../src/renderer/src/features/workspaces/sessionList";

const monitors = (count: number): RuntimeEvent => ({ type: "background_monitors_updated",
  monitors: Array.from({ length: count }, (_, index) => ({ id: `m${index}`, source: "terminal" as const, description: "构建", startedAt: 0 })) });
const waiting = (value: boolean): RuntimeEvent => ({ type: "background_wait_updated", backgroundWait: { waiting: value, monitorIds: [] } });
const running = (value: boolean): RuntimeEvent => ({ type: "run_state", running: value });
const user: RuntimeEvent = { type: "message_started", revision: 1, message: { id: "u", order: 1, role: "user", text: "进度？", timestamp: 1 } };
const play = (state: SessionActivityState | undefined, events: RuntimeEvent[], viewing = false) =>
  events.reduce((current, event) => nextSessionActivity(current, event, "r1", viewing), state);

test("going into a monitor wait shows monitoring, never a green unread dot", () => {
  const state = play(undefined, [user, running(true), monitors(1), waiting(true), running(false)])!;
  assert.equal(conversationStatusKind(state, false), "monitoring");
  assert.equal(unreadConversationCount({ a: state }), 0);
  const done = play(state, [monitors(0), waiting(false), running(true), running(false)])!;
  assert.equal(conversationStatusKind(done, false), "unread");
});

test("answering a message sent during monitoring is worth a dot, and monitoring shows again once read", () => {
  const suspended = play(undefined, [running(true), monitors(1), waiting(true), running(false)]);
  const answered = play(suspended, [waiting(false), running(true), user, waiting(true), running(false)])!;
  assert.equal(conversationStatusKind(answered, false), "unread");
  assert.equal(conversationStatusKind({ ...answered, unread: false }, true), "monitoring");
});

test("a conversation on screen is never unread, and repeated idle events do not create a dot", () => {
  assert.equal(play(undefined, [running(true), running(false)], true)!.unread, false);
  assert.equal(play({ running: false, unread: false }, [running(false)])!.unread, false);
});

test("elapsed time reads as a clock", () => {
  assert.equal(monitorElapsed(0, 8_400), "0:08");
  assert.equal(monitorElapsed(0, 3_725_000), "1:02:05");
  assert.equal(monitorElapsed(5_000, 0), "0:00");
});
