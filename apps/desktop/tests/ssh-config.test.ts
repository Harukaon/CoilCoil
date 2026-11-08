import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { listSshConfigHosts, validateSshHostAlias } from "../src/main/ssh-config.ts";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coil-ssh-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, "home"), systemConfigPath = join(root, "system", "ssh_config");
  const write = async (path: string, value: string) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); };
  return { root, homeDir, systemConfigPath, write, options: { homeDir, systemConfigPath } };
}

test("missing user and system configuration produces an empty inventory", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await listSshConfigHosts(f.options), []);
});

test("only literal positive aliases are listed; OpenSSH connection options remain unexpanded", async (t) => {
  const f = await fixture(t);
  await f.write(join(f.homeDir, ".ssh", "config"), `
Host orb prod-a prod-b !excluded wildcard-* dev? [ab]ox
  HostName 192.0.2.1
  User deploy
  IdentityFile /do/not/read/private/key
  ProxyCommand do-not-run-this
Host *
Match exec "do-not-run-this-either"
host=orb
HOST = "quoted-alias" # trailing comment
Host "bad alias" -oProxyCommand=anything
Host user@server.example
`);
  await f.write(f.systemConfigPath, "Host orb system-only\n");
  assert.deepEqual(await listSshConfigHosts(f.options), ["orb", "prod-a", "prod-b", "quoted-alias", "user@server.example", "system-only"].map(alias => ({ alias })));
});

test("quoted, tilde and sorted glob includes work; nested relative paths keep their original base", async (t) => {
  const f = await fixture(t);
  await f.write(join(f.homeDir, ".ssh", "config"), `Include "parts with spaces/*.conf" ~/extra.conf missing/*.conf\nHost last-user\n`);
  await f.write(join(f.homeDir, ".ssh", "parts with spaces", "20.conf"), "Host second\n");
  await f.write(join(f.homeDir, ".ssh", "parts with spaces", "10.conf"), "Host first\nInclude relative.inc\n");
  await f.write(join(f.homeDir, ".ssh", "relative.inc"), "Host base-relative\n");
  await f.write(join(f.homeDir, ".ssh", "parts with spaces", "relative.inc"), "Host must-not-use-include-directory\n");
  await f.write(join(f.homeDir, "extra.conf"), "Host home-extra\n");
  await f.write(f.systemConfigPath, "Include pieces/[ab]?.cfg\n");
  await f.write(join(dirname(f.systemConfigPath), "pieces", "a1.cfg"), "Host system-a\nInclude root-relative.conf\n");
  await f.write(join(dirname(f.systemConfigPath), "root-relative.conf"), "Host system-root-relative\n");
  await f.write(join(dirname(f.systemConfigPath), "pieces", "b2.cfg"), "Host system-b\n");
  await f.write(join(dirname(f.systemConfigPath), "pieces", "c1.cfg"), "Host not-matched\n");
  assert.deepEqual((await listSshConfigHosts(f.options)).map(item => item.alias), [
    "first", "base-relative", "second", "home-extra", "last-user", "system-a", "system-root-relative", "system-b",
  ]);
});

test("include cycles and symlink aliases are visited once, without reading IdentityFile", async (t) => {
  const f = await fixture(t);
  const config = join(f.homeDir, ".ssh", "config");
  const other = join(f.homeDir, ".ssh", "other.conf");
  await f.write(config, "Host first\nInclude other.conf alias.conf\nIdentityFile unavailable-key\n");
  await f.write(other, "Host second first\nInclude config\n");
  await symlink(other, join(f.homeDir, ".ssh", "alias.conf"));
  assert.deepEqual((await listSshConfigHosts(f.options)).map(item => item.alias), ["first", "second"]);
});

test("quoted hashes are filename characters and comments outside quotes are ignored", async (t) => {
  const f = await fixture(t);
  await f.write(join(f.homeDir, ".ssh", "config"), 'Include "with#hash.conf" # ignored.conf\nHost primary # not-an-alias\n');
  await f.write(join(f.homeDir, ".ssh", "with#hash.conf"), "Host included\n");
  assert.deepEqual((await listSshConfigHosts(f.options)).map(item => item.alias), ["included", "primary"]);
});

test("oversized files and malformed quoting are explicit discovery errors", async (t) => {
  const f = await fixture(t);
  const config = join(f.homeDir, ".ssh", "config");
  await f.write(config, "#".repeat(256 * 1024 + 1));
  await assert.rejects(listSshConfigHosts(f.options), /大小限制/);
  await f.write(config, 'Include "unclosed\n');
  await assert.rejects(listSshConfigHosts(f.options), /引号未闭合/);
});

test("include depth is bounded and ** does not recursively scan unrelated directories", async (t) => {
  const f = await fixture(t);
  const base = join(f.homeDir, ".ssh");
  await f.write(join(base, "config"), "Include parts/**/*.conf\n");
  await f.write(join(base, "parts", "one", "hosts.conf"), "Host included\n");
  await f.write(join(base, "parts", "one", "deeper", "hosts.conf"), "Host not-recursive\n");
  assert.deepEqual(await listSshConfigHosts(f.options), [{ alias: "included" }]);
  await f.write(join(base, "config"), "Include nested-0\n");
  for (let index = 0; index < 18; index++) await f.write(join(base, `nested-${index}`), `Include nested-${index + 1}\n`);
  await assert.rejects(listSshConfigHosts(f.options), /嵌套层数/);
});

test("SSH destinations are single safe argv values, not options or shell fragments", () => {
  for (const alias of ["orb", "prod-2", "user@host.example", "192.0.2.1", "::1"]) assert.equal(validateSshHostAlias(alias), alias);
  for (const alias of ["", "-oProxyCommand=x", "host name", "a\nb", "host;touch /tmp/x", "$(id)", "`id`", "host/command", "x".repeat(256)]) {
    assert.throws(() => validateSshHostAlias(alias), /别名无效/);
  }
});
