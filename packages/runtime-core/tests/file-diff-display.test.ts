import assert from "node:assert/strict";
import test from "node:test";
import { fileDiffDisplayText, toolResultText } from "../src/message-helpers.js";

test("edit cards show the full diff kept in details, not the one-line model text", () => {
  const result = {
    content: [{ type: "text", text: "已修改 a.txt（+1 -1）" }],
    details: { fileDiff: { path: "a.txt", additions: 1, deletions: 1, created: false, text: "已修改 a.txt（+1 -1）\n@@ -1,2 +1,2 @@\n hello\n-world\n+there" } },
  };
  assert.equal(fileDiffDisplayText(result) ?? toolResultText(result), result.details.fileDiff.text);
});

test("older sessions without the details text keep showing their content", () => {
  const result = {
    content: [{ type: "text", text: "已修改 a.txt（+1 -1）\n@@ -1 +1 @@\n-a\n+b" }],
    details: { fileDiff: { path: "a.txt", additions: 1, deletions: 1, created: false } },
  };
  assert.equal(fileDiffDisplayText(result), undefined);
  assert.equal(fileDiffDisplayText({ content: [] }), undefined);
  assert.equal(fileDiffDisplayText("text"), undefined);
});
