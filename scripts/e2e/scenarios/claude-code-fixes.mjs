import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preserveMacClipboard } from '../lib/clipboard-guard.mjs';

export const description = 'Claude终端：软换行、真实选区复制与仅删除Coil登记';
const fixture = mkdtempSync(join(tmpdir(), 'coil-claude-fixes-'));
const executable = join(fixture, 'claude');
const script = join(fixture, 'fixture.cjs');
const clipboardMarker = `coil-e2e-${randomUUID().slice(0, 12)}`;
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
copyFileSync(new URL('../fixtures/claude-code.cjs', import.meta.url), script);
writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
chmodSync(executable, 0o700);
process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
export const launchOptions = { projects: ['projA'], env: { COILCOIL_CLAUDE_EXECUTABLE: executable, CLAUDE_CONFIG_DIR: fixture, COILCOIL_CLIPBOARD_TEST_MARKER: clipboardMarker } };

export async function run({ app, page, paths, check, shot }) {
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15_000;
    while (!await predicate()) { assert.ok(Date.now() < deadline, label); await new Promise(resolve => setTimeout(resolve, 50)); }
  };
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude Code', exact: true }).click();
  const region = page.getByRole('region', { name: 'Claude Code 会话', exact: true });
  await region.waitFor();
  const list = () => page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA);
  await until(async () => (await list()).length === 1, 'Session registration missing');
  const [session] = await list();
  const snapshot = () => page.evaluate(id => window.coilcoil.getClaudeCodeTerminal(id), session.id);
  await until(async () => (await snapshot())?.output.includes('CLAUDE_FIXTURE_READY'), 'Terminal did not start');
  await page.locator('.claude-code-terminal textarea').focus();
  await page.keyboard.type('line1');
  await page.keyboard.press('Shift+Enter');
  await until(async () => (await snapshot())?.output.includes('SOFT_NEWLINE'), 'Shift+Enter did not send LF');
  assert.equal((await snapshot()).session.activity, 'starting', 'Soft newline submitted a prompt');
  assert.equal((await list())[0].messageCount, 1, 'Soft newline unexpectedly added a user message');
  await page.keyboard.type('line2');
  await page.keyboard.press('Enter');
  await until(async () => (await snapshot())?.output.includes('MULTILINE_RECEIVED "line1\\nline2"'), 'Multiline input was split into prompts');
  check('Shift+Enter只换行，Enter提交完整多行输入', true);

  if (process.platform === 'darwin') {
    const clipboardGuard = preserveMacClipboard(clipboardMarker);
    const readClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText());
    try {
      clipboardGuard.assertOwned();
      const screen = await page.locator('.claude-code-terminal .xterm-screen').boundingBox();
      assert.ok(screen);
      await page.mouse.move(screen.x + 1, screen.y + 1);
      await page.mouse.down();
      await page.mouse.move(screen.x + Math.min(650, screen.width - 3), screen.y + Math.min(110, screen.height - 3), { steps: 8 });
      await page.mouse.up();
      await page.keyboard.press('Meta+c');
      await until(async () => (await readClipboard()).includes(clipboardMarker), 'Selected terminal text did not reach the real system clipboard');
      clipboardGuard.checkpoint();
      const selected = await readClipboard();
      assert.ok(/CLAUDE_FIXTURE_READY|SOFT_NEWLINE|MULTILINE_RECEIVED/.test(selected));
      check('鼠标选择终端文本后Cmd+C确实写入系统剪贴板', true);
      clipboardGuard.assertOwned();
      await app.evaluate(({ clipboard }, marker) => clipboard.writeText(`${marker}: before context menu`), clipboardMarker);
      clipboardGuard.checkpoint();
      await page.mouse.click(screen.x + 100, screen.y + 25, { button: 'right' });
      await page.getByRole('menuitem', { name: '复制终端选中文本', exact: true }).click();
      await until(async () => (await readClipboard()) === selected, 'Terminal context menu did not copy the real selection');
      clipboardGuard.checkpoint(selected);
      check('终端右键菜单也将选区写入真实系统剪贴板', true);
      await shot('terminal-selection');
    } finally { clipboardGuard.restore(); }
  }

  const transcript = (await list())[0].path;
  assert.ok(transcript.endsWith('.jsonl'));
  const original = readFileSync(transcript, 'utf8');
  const row = page.locator('.conversation-row').filter({ has: page.locator('.conversation-engine-icon') }).first();
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '从 Coil 移除会话', exact: true }).click();
  await page.getByRole('button', { name: '移除', exact: true }).click();
  await until(async () => (await list()).length === 0, 'Deleted session remains registered');
  assert.equal(readFileSync(transcript, 'utf8'), original, 'Deleting the Coil registration changed official history');
  assert.equal(await region.count(), 0, 'Deleted terminal stayed selected');
  await page.reload();
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).waitFor();
  assert.deepEqual(await list(), [], 'Deleted registration returned after reload');
  assert.equal(readFileSync(transcript, 'utf8'), original);
  check('运行会话可从Coil登记处删除，原始Claude日志保留，刷新不会复活', true);
}
