import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const description = '原生Claude默认配置：保持未设置的环境变量，复用HOME下的初始化状态';
const fixture = mkdtempSync(join(tmpdir(), 'coil-claude-default-profile-fixture-'));
const executable = join(fixture, 'claude');
const script = join(fixture, 'fixture.cjs');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
copyFileSync(new URL('../fixtures/claude-code-default-profile.cjs', import.meta.url), script);
writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
chmodSync(executable, 0o700);
process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
export const launchOptions = {
  projects: ['projA'],
  env: { COILCOIL_CLAUDE_EXECUTABLE: executable, CLAUDE_CONFIG_DIR: '' },
};

export async function run({ app, page, root, paths, check, shot }) {
  const home = join(root, 'home');
  const mainHome = await app.evaluate(() => process.env.HOME);
  assert.equal(realpathSync(mainHome), realpathSync(home), 'Fixture must use the harness home, never the real user home');
  const defaultFile = join(home, '.claude.json');
  const overriddenFile = join(home, '.claude', '.claude.json');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const existing = JSON.stringify({ hasCompletedOnboarding: true, fixtureProfile: 'DEFAULT_EXISTING_PROFILE' });
  const fresh = JSON.stringify({ hasCompletedOnboarding: false, fixtureProfile: 'FRESH_EXPLICIT_PROFILE' });
  writeFileSync(defaultFile, existing);
  writeFileSync(overriddenFile, fresh);

  const until = async (predicate, label) => {
    const deadline = Date.now() + 15_000;
    while (!await predicate()) {
      assert.ok(Date.now() < deadline, label);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const available = await page.evaluate(() => window.coilcoil.getClaudeCodeAvailability());
  assert.equal(available.available, true, available.reason);
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude Code', exact: true }).click();
  await page.getByRole('region', { name: 'Claude Code 会话', exact: true }).waitFor();
  const sessions = () => page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA);
  await until(async () => (await sessions()).length === 1, 'Native session was not registered');
  const [session] = await sessions();
  const terminal = () => page.evaluate(id => window.coilcoil.getClaudeCodeTerminal(id), session.id);
  await until(async () => (await terminal())?.output.includes('DEFAULT_PROFILE_FIXTURE_READY'), 'Profile fixture did not finish startup');

  const metadata = JSON.parse(readFileSync(join(home, 'coil-default-profile-launch.json'), 'utf8'));
  assert.equal(realpathSync(metadata.home), realpathSync(home));
  assert.equal(metadata.configOverridePresent, false, 'Coil must not add CLAUDE_CONFIG_DIR to the CLI launch environment');
  assert.equal(metadata.configOverride, null);
  assert.equal(realpathSync(metadata.globalConfigPath), realpathSync(defaultFile));
  check('真实PTY子进程未被注入默认CLAUDE_CONFIG_DIR，读取HOME/.claude.json', true);

  assert.equal(metadata.completedOnboarding, true);
  assert.equal(metadata.profileMarker, 'DEFAULT_EXISTING_PROFILE');
  const snapshot = await terminal();
  assert.equal(snapshot.status, 'running');
  assert.match(snapshot.output, /DEFAULT_PROFILE_REUSED/);
  assert.doesNotMatch(snapshot.output, /FRESH_PROFILE|Welcome|Security notes/);
  check('默认配置已完成初始化时，终端直接复用原状态且不重复欢迎引导', true);

  assert.equal(readFileSync(defaultFile, 'utf8'), existing);
  assert.equal(readFileSync(overriddenFile, 'utf8'), fresh);
  check('默认与显式目录两份状态文件均保持原样，没有复制配置或伪造初始化标记', true);
  await shot('default-profile-reused');
}
