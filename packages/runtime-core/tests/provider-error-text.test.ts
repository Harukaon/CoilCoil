import assert from "node:assert/strict";
import test from "node:test";
import { providerErrorText } from "../src/provider-error-text.ts";

test("a long provider wait becomes a recovery time", () => {
  const at = new Date(2026, 11, 19, 14, 18, 17).getTime();
  const text = providerErrorText('Server requested 5502s retry delay (max: 60s). 429 {"type":"error"}', at);
  assert.match(text, /额度已用完/);
  assert.match(text, /15:49/);
  assert.doesNotMatch(text, /429|Server/);
});

test("other provider errors keep their own wording", () => {
  assert.equal(providerErrorText("Connection error.", 0), "Connection error.");
});
