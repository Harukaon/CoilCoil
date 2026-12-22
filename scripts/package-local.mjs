#!/usr/bin/env node
// Builds an unpacked desktop app whose version names the day it was really built.
// Local builds used to pass the version by hand; on 2026-12-19 it was forgotten and
// the app kept reporting the 20261104.3 from package.json.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const desktop = join(root, "apps/desktop");
const release = join(desktop, "release");
const now = new Date();
const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
const used = (existsSync(release) ? readdirSync(release) : [])
  .map((name) => new RegExp(`^build-${day}\\.(\\d+)$`).exec(name)?.[1])
  .filter(Boolean)
  .map(Number);
const build = `${day}.${Math.max(0, ...used) + 1}`;
const base = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version.replace(/\.local\..*$/, "");
const version = `${base}.local.${build}`;

const result = spawnSync("npm", [
  "run", "package:dir", "--",
  `-c.extraMetadata.version=${version}`,
  `-c.directories.output=release/build-${build}`,
], { cwd: desktop, stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`\n${version}\n${join(release, `build-${build}`)}`);
