import assert from "node:assert/strict";
import test from "node:test";
import { loadDraft, saveDraft } from "../src/renderer/src/features/composer/draftStorage";

function store() {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}
const text = (value: string) => ({ version: 1 as const, parts: [{ type: "text" as const, text: value }] });

test("a draft survives a restart, and an emptied one is forgotten", () => {
  const local = store();
  saveDraft(local, "/s/a.jsonl", text("没写完"));
  assert.deepEqual(loadDraft(local, "/s/a.jsonl"), text("没写完"));
  assert.equal(loadDraft(local, "/s/b.jsonl"), undefined);
  saveDraft(local, "/s/a.jsonl", text(""));
  assert.equal(local.length, 0);
});

test("only the newest 50 drafts are kept, damaged data is ignored, and a full disk never throws", () => {
  const local = store();
  for (let index = 0; index < 52; index += 1) saveDraft(local, `s${index}`, text(`${index}`), index + 1);
  assert.equal(local.length, 50);
  assert.equal(loadDraft(local, "s0"), undefined);
  assert.deepEqual(loadDraft(local, "s51"), text("51"));
  local.setItem("coilcoil.composer-draft:bad", '{"document":{"version":1,"parts":[null]}}');
  assert.equal(loadDraft(local, "bad"), undefined);
  assert.doesNotThrow(() => saveDraft({ ...local, setItem() { throw new Error("quota"); } }, "x", text("y")));
});
