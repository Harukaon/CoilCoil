import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { directoryBytes } from "../src/main/directory-size";

test("directory size covers nested files, ignores links and tolerates a missing directory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "directory-size-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "nested"));
  writeFileSync(join(root, "a"), "12345");
  writeFileSync(join(root, "nested", "b"), "123");
  symlinkSync(root, join(root, "loop"));
  assert.equal(await directoryBytes(root, { readdir, stat }), 8);
  assert.equal(await directoryBytes(join(root, "missing"), { readdir, stat }), 0);
});
