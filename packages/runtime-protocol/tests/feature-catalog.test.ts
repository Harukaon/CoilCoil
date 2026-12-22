import assert from "node:assert/strict";
import test from "node:test";
import { FEATURES, isFeatureId } from "../src/feature-catalog.ts";

test("every feature has a unique, stable-looking id and a name", () => {
  assert.equal(FEATURES.length, 133);
  assert.equal(new Set(FEATURES.map((feature) => feature.id)).size, FEATURES.length);
  assert.equal(new Set(FEATURES.map((feature) => feature.name)).size, FEATURES.length, "two features share a name");
  for (const feature of FEATURES) {
    assert.match(feature.id, /^[a-z]+\.[a-z-]+$/);
    assert.ok(feature.name && feature.counts && feature.group);
  }
});

test("switched-off features are marked, so zero uses is not read as disinterest", () => {
  assert.deepEqual(FEATURES.filter((feature) => feature.disabled).map((feature) => feature.id), ["settings.shortcuts", "bubble.ask"]);
});

test("only ids from the catalog are accepted", () => {
  assert.equal(isFeatureId("chat.send"), true);
  for (const value of ["/Users/me/secret.txt", "https://example.com", "toString", "", undefined, 3, { id: "chat.send" }]) {
    assert.equal(isFeatureId(value), false);
  }
});
