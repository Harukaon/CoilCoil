import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preserveMacClipboard } from '../lib/clipboard-guard.mjs';

export const description = 'Claude真实系统剪贴板：OSC52、原生选区复制、重放与查询隔离';
const fixture = mkdtempSync(join(tmpdir(), 'coil-claude-clipboard-'));
const executable = join(fixture, 'claude');
const script = join(fixture, 'fixture.cjs');
const inputLog = join(fixture, 'input.jsonl');
const marker = `coil-e2e-${randomUUID().slice(0, 12)}`;
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
copyFileSync(new URL('../fixtures/claude-code-clipboard.cjs', import.meta.url), script);
writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
chmodSync(executable, 0o700);
process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
export const launchOptions = { projects: ['projA'], env: {
  COILCOIL_CLAUDE_EXECUTABLE: executable, CLAUDE_CONFIG_DIR: fixture,
  COILCOIL_CLIPBOARD_TEST_MARKER: marker, COILCOIL_CLIPBOARD_INPUT_LOG: inputLog,
} };

export async function run({ app, page, paths, check, shot }) {
  if (process.platform !== 'darwin') { check('真实系统剪贴板场景仅在macOS执行，其他平台不改动剪贴板', true); return; }
  const until = async (predicate, label) => {
    const deadline = Date.now() + 10_000;
    while (!await predicate()) { assert.ok(Date.now() < deadline, label); await new Promise(resolve => setTimeout(resolve, 30)); }
  };
  const guard = preserveMacClipboard(marker);
  let session;
  let installedReadSpy = false;
  const readActual = () => app.evaluate(({ clipboard }) => globalThis.__coilE2EOriginalClipboardReadText
    ? globalThis.__coilE2EOriginalClipboardReadText.call(clipboard) : clipboard.readText());
  const expectClipboard = async (expected, label) => {
    await until(async () => (await readActual()) === expected, label);
    guard.checkpoint(expected);
  };
  const writeSentinel = async name => {
    guard.assertOwned();
    const value = `${marker}: ${name}`;
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), value);
    await expectClipboard(value, 'Synthetic clipboard sentinel was not written');
    return value;
  };
  const snapshot = () => page.evaluate(id => window.coilcoil.getClaudeCodeTerminal(id), session.id);
  const command = async name => {
    await page.evaluate(({ id, text }) => window.coilcoil.writeClaudeCodeTerminal(id, `${text}\r`), { id: session.id, text: name });
    await until(async () => (await snapshot())?.output.includes(`${marker}: DONE ${name}`), `Fixture did not complete ${name}`);
  };
  try {
    await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Claude Code', exact: true }).click();
    await page.getByRole('region', { name: 'Claude Code 会话', exact: true }).waitFor();
    await until(async () => (await page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA)).length === 1, 'Clipboard session not registered');
    [session] = await page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA);
    await until(async () => (await snapshot())?.output.includes('CLIPBOARD_FIXTURE_READY'), 'Clipboard fixture did not start');
    await writeSentinel('INITIAL');

    for (const name of ['bel', 'st', 'split']) {
      guard.assertOwned();
      const before = (await snapshot()).sequence;
      await command(name);
      await expectClipboard(`${marker}: OSC ${name.toUpperCase()} 中文\nsecond line 😀`, `OSC52 ${name} did not reach the real system clipboard`);
      if (name === 'split') assert.ok((await snapshot()).sequence - before >= 3, 'Split fixture did not span multiple PTY data events');
      check(`真实PTY的OSC52 ${name.toUpperCase()}将Unicode和换行完整写入系统剪贴板`, true);
    }

    const replaySentinel = await writeSentinel('KEEP_AFTER_REPLAY');
    const generation = (await snapshot()).generation;
    await page.reload();
    await page.locator('.conversation-row').filter({ has: page.locator('.conversation-engine-icon') }).first().click();
    await page.getByRole('region', { name: 'Claude Code 会话', exact: true }).waitFor();
    await until(async () => (await snapshot())?.output.includes('DONE split'), 'Terminal replay missing');
    assert.equal((await snapshot()).generation, generation, 'Replay regression must reattach to the same CLI generation');
    await new Promise(resolve => setTimeout(resolve, 180));
    await expectClipboard(replaySentinel, 'Replaying old OSC52 overwrote the current clipboard');
    check('刷新重放历史OSC52不会再次覆盖系统剪贴板', true);

    const querySentinel = await writeSentinel('SYNTHETIC_QUERY_SECRET');
    await app.evaluate(({ clipboard }) => {
      globalThis.__coilE2EClipboardReads = 0;
      globalThis.__coilE2EOriginalClipboardReadText = clipboard.readText;
      clipboard.readText = function (...args) { globalThis.__coilE2EClipboardReads++; return globalThis.__coilE2EOriginalClipboardReadText.apply(this, args); };
    });
    installedReadSpy = true;
    await command('query');
    await new Promise(resolve => setTimeout(resolve, 180));
    await expectClipboard(querySentinel, 'OSC52 query changed the clipboard');
    assert.equal(await app.evaluate(() => globalThis.__coilE2EClipboardReads), 0, 'OSC52 query read clipboard data');
    const stdin = existsSync(inputLog) ? readFileSync(inputLog, 'utf8').trim().split('\n').filter(Boolean).map(line => Buffer.from(JSON.parse(line).data, 'base64').toString()).join('') : '';
    assert.ok(!stdin.includes(querySentinel) && !stdin.includes(Buffer.from(querySentinel).toString('base64')), 'OSC52 query leaked synthetic clipboard content to the PTY');
    await app.evaluate(({ clipboard }) => { clipboard.readText = globalThis.__coilE2EOriginalClipboardReadText; delete globalThis.__coilE2EOriginalClipboardReadText; delete globalThis.__coilE2EClipboardReads; });
    installedReadSpy = false;
    check('OSC52查询既不调用系统剪贴板读取，也不向PTY回传内容', true);

    guard.assertOwned();
    await command('select');
    const screen = await page.locator('.claude-code-terminal .xterm-screen').boundingBox();
    assert.ok(screen);
    await page.mouse.move(screen.x + 1, screen.y + 1);
    await page.mouse.down();
    await page.mouse.move(screen.x + Math.min(650, screen.width - 3), screen.y + 35, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.press('Meta+c');
    await until(async () => { const text = await readActual(); return text.includes(marker) && text.includes('SELECTABLE_TERMINAL'); }, 'Cmd+C did not copy the actual terminal selection');
    guard.checkpoint();
    const selectedText = await readActual();
    check('鼠标选择终端文本后Cmd+C确实写入macOS系统剪贴板', true);

    await writeSentinel('BEFORE_CONTEXT_MENU');
    await page.mouse.click(screen.x + 110, screen.y + 12, { button: 'right' });
    await page.getByRole('menuitem', { name: '复制终端选中文本', exact: true }).click();
    await expectClipboard(selectedText, 'Terminal context menu did not write the actual system clipboard');
    check('终端右键复制写入同一真实选区，而非仅更新测试变量', true);
    await shot('native-system-clipboard');
  } finally {
    if (installedReadSpy) await app.evaluate(({ clipboard }) => { clipboard.readText = globalThis.__coilE2EOriginalClipboardReadText; delete globalThis.__coilE2EOriginalClipboardReadText; delete globalThis.__coilE2EClipboardReads; }).catch(() => undefined);
    if (session) await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), session.id).catch(() => undefined);
    const restored = guard.restore();
    check(restored.restored ? '测试结束后按原生item/type/bytes恢复原剪贴板所有格式' : '检测到其他复制操作，保留当前剪贴板新内容', true);
  }
}
