// Puts the pinned Cua Driver executable in build/computer-use/<arch>/ (macOS only).
// It is about 27 MB, so it is downloaded and checked instead of committed. To upgrade,
// change the version together with both checksums from the release's checksums.txt.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const VERSION = "0.84.1";
const ARCHIVES = {
  arm64: { name: "arm64", sha256: "42d7da9caa3207b1ac6dfa71a0ece93dd7599108aa20bcd97e36c942916147f1" },
  x64: { name: "x86_64", sha256: "e88dd84c5e235f82d92f10aeddc020b6cdb42140f8f154f125edb8d8d54b6ab2" },
};

if (process.platform === "darwin") {
  const arch = process.env.npm_config_arch || process.arch;
  const archive = ARCHIVES[arch];
  if (!archive) throw new Error(`No Cua Driver build for ${arch}`);
  const directory = join(resolve(import.meta.dirname, ".."), "build", "computer-use", arch);
  const driver = join(directory, "cua-driver");
  const stamp = join(directory, "VERSION");
  if (!existsSync(driver) || !existsSync(stamp) || readFileSync(stamp, "utf8") !== VERSION) {
    const url = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${VERSION}/cua-driver-rs-${VERSION}-darwin-${archive.name}-binary.tar.gz`;
    console.log(`Downloading Cua Driver ${VERSION} (${arch})`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Cua Driver download failed: HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(data).digest("hex");
    if (actual !== archive.sha256) throw new Error(`Cua Driver checksum mismatch: ${actual}`);
    mkdirSync(directory, { recursive: true });
    const staging = mkdtempSync(join(directory, "download-"));
    try {
      const file = join(staging, "driver.tar.gz");
      writeFileSync(file, data);
      const result = spawnSync("tar", ["-xzf", file, "-C", staging, "cua-driver"], { stdio: "inherit" });
      if (result.status !== 0) throw new Error("Could not extract Cua Driver");
      chmodSync(join(staging, "cua-driver"), 0o755);
      renameSync(join(staging, "cua-driver"), driver);
      writeFileSync(stamp, VERSION);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}
