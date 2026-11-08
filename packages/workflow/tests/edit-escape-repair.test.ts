import assert from "node:assert/strict";
import test from "node:test";
import { decodeLiteralEscapes, repairEscapedEdits } from "../extensions/edit-escape-repair.ts";

test("字面 \\uXXXX 和丢了 u 的换页符形态都还原成原字符，代理对也能拼回去", () => {
  assert.equal(decodeLiteralEscapes("\\u56fe\\u7247"), "图片");
  assert.equal(decodeLiteralEscapes("- \ffffd"), "- �");
  assert.equal(decodeLiteralEscapes("\\ud83d\\ude00"), "😀");
  assert.equal(decodeLiteralEscapes("plain"), "plain");
});

test("oldText 原样找不到、解码后找得到时，oldText 和 newText 一起还原", () => {
  const content = "| image 图片 | 素材库里的图 |\n";
  const input = { path: "a.md", edits: [{ oldText: "| image \\u56fe\\u7247 |", newText: "| image \\u914d\\u56fe |" }] };
  assert.equal(repairEscapedEdits(content, input), 1);
  assert.deepEqual(input.edits[0], { oldText: "| image 图片 |", newText: "| image 配图 |" });
});

test("源码里本来就写着转义时原样匹配先成功，不会被改写", () => {
  const content = "const EMPTY_CELL = /^(\\u2014|\\u2013|-)$/i;\n";
  const input = { edits: [{ oldText: "/^(\\u2014|\\u2013|-)$/i", newText: "/^(\\u2014|-)$/i" }] };
  assert.equal(repairEscapedEdits(content, input), 0);
  assert.deepEqual(input.edits[0], { oldText: "/^(\\u2014|\\u2013|-)$/i", newText: "/^(\\u2014|-)$/i" });
});

test("解码后也找不到就保持原样，让 edit 照常报错", () => {
  const input = { edits: [{ oldText: "\\u4e0d\\u5b58\\u5728", newText: "x" }] };
  assert.equal(repairEscapedEdits("完全无关的内容\n", input), 0);
  assert.equal(input.edits[0]!.oldText, "\\u4e0d\\u5b58\\u5728");
});

test("只改需要还原的那几处；CRLF 文件和缺少 edits 的输入也能处理", () => {
  const content = "第一行\r\n第二行\r\n";
  const input = { edits: [
    { oldText: "第一行", newText: "1" },
    { oldText: "\\u7b2c\\u4e8c\\u884c", newText: "\\u4e8c" },
  ] };
  assert.equal(repairEscapedEdits(content, input), 1);
  assert.deepEqual(input.edits, [{ oldText: "第一行", newText: "1" }, { oldText: "第二行", newText: "二" }]);
  assert.equal(repairEscapedEdits(content, { path: "a" }), 0);
});
