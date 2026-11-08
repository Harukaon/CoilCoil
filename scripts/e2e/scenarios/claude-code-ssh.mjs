import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preserveMacClipboard } from '../lib/clipboard-guard.mjs';

export const description = 'SSH Claude：别名选择、远端检测、真实Python PTY、会话归属与恢复（无网络）';
const fixture = mkdtempSync(join(tmpdir(), 'coil-ssh-e2e-fixture-'));
const executable = join(fixture, 'ssh');
const script = join(fixture, 'ssh.cjs');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
copyFileSync(new URL('../fixtures/claude-code-ssh.cjs', import.meta.url), script);
writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${quote(fixture)} "$@"\n`);
chmodSync(executable, 0o700);
process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
export const launchOptions = {
  projects: ['projA'],
  env: { COILCOIL_SSH_EXECUTABLE: executable, COILCOIL_CLAUDE_EXECUTABLE: join(fixture, 'no-local-claude'), SHELL: '/bin/bash', CLAUDE_CONFIG_DIR: '' },
};

export async function run({ app, page, root, paths, ui, check, shot }) {
  paths.projA = realpathSync(paths.projA);
  const localHome = join(root, 'home');
  assert.equal(realpathSync(await app.evaluate(() => process.env.HOME)), realpathSync(localHome));
  const remoteHome = join(root, 'remote-home');
  const remoteBin = join(remoteHome, '.local', 'bin');
  const config = join(remoteHome, '.claude');
  const requestedCwd = join(remoteHome, "workspace with ' spaces");
  mkdirSync(remoteBin, { recursive: true });
  mkdirSync(requestedCwd, { recursive: true });
  mkdirSync(join(localHome, '.ssh'), { recursive: true });
  writeFileSync(join(localHome, '.ssh', 'config'), 'Host fixture-ssh\n  HostName unused.invalid\nHost second-fixture\n  HostName second.invalid\nHost *\n  ServerAliveInterval 15\n');
  const remotePath = `${remoteBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  const inputLog = join(remoteHome, 'synthetic-pty-input.log');
  const remoteTmpPath = join(remoteHome, 'tmp');
  mkdirSync(remoteTmpPath, { recursive: true });
  const remoteTmp = realpathSync(remoteTmpPath);
  const exports = `export PATH=${quote(remotePath)}\nexport CLAUDE_CONFIG_DIR=${quote(config)}\nexport TMPDIR=${quote(remoteTmp)}\nexport COIL_FIXTURE_INPUT_LOG=${quote(inputLog)}\nexport COIL_FIXTURE_BRACKETED_PASTE=1\n`;
  writeFileSync(join(remoteHome, '.bash_profile'), exports);
  writeFileSync(join(remoteHome, '.bashrc'), exports);
  writeFileSync(join(fixture, 'remote.json'), JSON.stringify({ home: remoteHome, path: remotePath, tmpDir: remoteTmp, aliases: ['fixture-ssh', 'second-fixture'] }));
  const cliScript = join(remoteHome, 'fixture-cli.cjs');
  copyFileSync(new URL('../fixtures/claude-code.cjs', import.meta.url), cliScript);
  const claude = join(remoteBin, 'claude');
  writeFileSync(claude, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cliScript)} "$@"\n`);
  chmodSync(claude, 0o700);
  const canonicalCwd = realpathSync(requestedCwd);
  const officialProject = join(config, 'projects', canonicalCwd.replace(/[^a-zA-Z0-9-]/g, '-'));
  mkdirSync(officialProject, { recursive: true });
  const externalId = 'e1750000-0000-4000-8000-000000000099';
  const externalTitle = 'UNOWNED_REMOTE_HISTORY_MUST_NOT_APPEAR';
  writeFileSync(join(officialProject, `${externalId}.jsonl`), [
    { type: 'user', sessionId: externalId, cwd: canonicalCwd, timestamp: new Date().toISOString(), message: { content: 'Unowned remote history' } },
    { type: 'custom-title', sessionId: externalId, customTitle: externalTitle },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  const until = async (predicate, label) => {
    const deadline = Date.now() + 20_000;
    while (!await predicate()) {
      assert.ok(Date.now() < deadline, label);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const sshCalls = () => existsSync(join(fixture, 'ssh-calls.jsonl')) ? readFileSync(join(fixture, 'ssh-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  const launches = () => existsSync(join(config, 'launches.jsonl')) ? readFileSync(join(config, 'launches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  const sessions = () => page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA);
  const get = id => page.evaluate(id => window.coilcoil.getClaudeCodeTerminal(id), id);
  const write = (id, data) => page.evaluate(({ id, data }) => window.coilcoil.writeClaudeCodeTerminal(id, data), { id, data });
  const waitOutput = (id, text) => until(async () => (await get(id))?.output.includes(text), `Missing remote PTY output: ${text}`);
  const tree = page.locator('.project-tree').filter({ has: page.getByRole('button', { name: '在 projA 中新建对话', exact: true }) });
  const nativeRows = tree.locator('.conversation-row').filter({ has: page.locator('.conversation-engine-icon') });
  const assertOwned = async ids => {
    assert.deepEqual((await sessions()).map(s => s.id).sort(), [...ids].sort());
    assert.equal(await page.locator('.conversation-row').filter({ hasText: externalTitle }).count(), 0);
  };
  const available = await page.evaluate(() => window.coilcoil.getClaudeCodeAvailability());
  assert.equal(available.available, false, 'This scenario must not use the installed local Claude');
  await assertOwned([]);
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
  assert.equal(await page.getByRole('menuitem', { name: 'Claude Code', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('menuitem', { name: 'Claude Code（SSH）', exact: true }).isEnabled(), true);
  assert.match(await page.locator('.new-conversation-menu').getAttribute('class'), /action-menu-popover/);
  await page.getByRole('menuitem', { name: 'Claude Code（SSH）', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '通过 SSH 启动 Claude Code', exact: true });
  await dialog.waitFor();
  await page.getByRole('button', { name: 'SSH 主机', exact: true }).click();
  await page.getByRole('option', { name: 'fixture-ssh', exact: true }).waitFor();
  assert.equal(await page.getByRole('option', { name: 'second-fixture', exact: true }).count(), 1);
  await page.getByRole('option', { name: '手动输入主机或别名…', exact: true }).click();
  await page.getByRole('textbox', { name: '主机或 SSH 别名', exact: true }).fill('fixture-ssh');
  assert.equal(sshCalls().length, 0, 'Listing aliases or editing the dialog must not connect');
  check('共享创建菜单在本机CLI缺失时仍可选择SSH，配置别名与手动输入均可用且不自动连接', true);

  const cwdInput = page.getByRole('textbox', { name: '远程工作目录', exact: true });
  const inspect = page.getByRole('button', { name: '检测连接与 Claude Code', exact: true });
  const start = page.getByRole('button', { name: '启动会话', exact: true });
  await cwdInput.fill(join(remoteHome, 'missing-directory'));
  await inspect.click();
  await until(async () => await dialog.getByRole('alert').count() > 0, 'Invalid remote cwd was not reported');
  assert.equal(await start.isDisabled(), true);
  assert.equal(launches().length, 0);
  await cwdInput.fill(requestedCwd);
  await inspect.click();
  await until(async () => await start.isEnabled(), 'Valid remote Claude inspection did not enable launch');
  assert.equal(launches().length, 0, 'Inspection must not start an agent session');
  await cwdInput.fill(`${requestedCwd}/.`);
  assert.equal(await start.isDisabled(), true, 'Changing remote target must invalidate a previous inspection');
  await inspect.click();
  await until(async () => await start.isEnabled(), 'Changed remote cwd was not re-inspected');
  check('远端目录和CLI显式检测，失败不启动；修改目标后必须重新验证', true);
  writeFileSync(join(fixture, 'reject-next-start'), 'one failed transport launch');
  await start.click();
  await dialog.getByRole('alert').filter({ hasText: 'Fixture SSH launch failed' }).waitFor();
  assert.equal(await dialog.isVisible(), true, 'A failed launch must retain the SSH dialog');
  assert.equal(await cwdInput.inputValue(), `${requestedCwd}/.`);
  assert.equal(await page.getByRole('textbox', { name: '主机或 SSH 别名', exact: true }).inputValue(), 'fixture-ssh');
  assert.equal(await start.isEnabled(), true, 'A failed launch must permit retrying without re-entering the target');
  assert.equal(launches().length, 0);
  await assertOwned([]);
  check('检测成功后的启动失败保留弹窗和目标，显示真实错误并允许直接重试', true);
  await start.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('region', { name: 'Claude Code 会话', exact: true }).waitFor();
  await until(async () => (await sessions()).length === 1, 'Remote session was not registered');
  const [session] = await sessions();
  await waitOutput(session.id, 'CLAUDE_FIXTURE_READY');
  assert.ok(session.ssh);
  assert.equal(session.ssh.hostAlias, 'fixture-ssh');
  assert.equal(realpathSync(session.ssh.remoteCwd), canonicalCwd);
  assert.notEqual(session.id, session.nativeSessionId, 'Remote UI identity must include host scope');
  assert.equal(launches()[0].id, session.nativeSessionId);
  assert.deepEqual(launches()[0].args.slice(0, 2), ['--session-id', session.nativeSessionId]);
  assert.equal(realpathSync(launches()[0].cwd), canonicalCwd);
  await page.locator('.claude-code-header small').filter({ hasText: 'SSH · fixture-ssh' }).waitFor();
  await until(async () => await nativeRows.locator('[data-process-status="running"]').count() === 1, 'Live SSH icon was not activated');
  assert.equal(await nativeRows.locator('.coil-orbit').count(), 0);
  await assertOwned([session.id]);
  check('真实Python远端PTY启动，含空格引号的目录完整保留，显示SSH来源且只登记本次会话', true);

  const initialGeneration = (await get(session.id)).generation;
  const input = () => existsSync(inputLog) ? readFileSync(inputLog, 'utf8') : '';
  const uploads = () => {
    return readdirSync(remoteTmp).filter(name => name.startsWith('coilcoil-claude-attachments-')).flatMap(directory => {
      const attachments = join(remoteTmp, directory);
      return readdirSync(attachments).filter(name => !name.endsWith('.part')).map(name => join(attachments, name));
    });
  };
  const dropBytes = Buffer.from('SSH dragged file 中文\nsynthetic content\n');
  const beforeDrop = input();
  await page.locator('.claude-code-terminal').evaluate((element, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], "file with ' quotes $(not-a-command).txt", { type: 'text/plain' }));
    element.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    element.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, [...dropBytes]);
  await until(() => uploads().some(path => readFileSync(path).equals(dropBytes)), 'Dropped file did not reach the actual SSH helper filesystem');
  const uploadedFile = uploads().find(path => readFileSync(path).equals(dropBytes));
  await until(() => input().slice(beforeDrop.length).includes(quote(uploadedFile)), 'Dropped file did not insert the escaped remote path into the PTY');
  assert.equal(/[\r\n]/.test(input().slice(beforeDrop.length)), false, 'Dropping a file must not submit the prompt');
  await write(session.id, '\x03');
  const nativeDropBytes = Buffer.from('Native Electron File path 中文\n');
  const nativeDropPath = join(paths.projA, "local drag ' 中文.txt");
  writeFileSync(nativeDropPath, nativeDropBytes);
  await page.evaluate(() => {
    const picker = document.createElement('input');
    picker.type = 'file'; picker.id = 'e2e-native-file'; picker.hidden = true;
    document.body.append(picker);
  });
  await page.locator('#e2e-native-file').setInputFiles(nativeDropPath);
  const beforeNativeDrop = input();
  await page.locator('.claude-code-terminal').evaluate(element => {
    const picker = document.querySelector('#e2e-native-file');
    const transfer = new DataTransfer();
    transfer.items.add(picker.files[0]);
    element.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    picker.remove();
  });
  await until(() => uploads().some(path => readFileSync(path).equals(nativeDropBytes)), 'Native Electron File was not uploaded from its local path');
  const nativeUploadedFile = uploads().find(path => readFileSync(path).equals(nativeDropBytes));
  await until(() => input().slice(beforeNativeDrop.length).includes(quote(nativeUploadedFile)), 'Native drag did not insert the remote path');
  assert.equal(input().slice(beforeNativeDrop.length).includes(nativeDropPath), false, 'SSH Claude must not receive a client-only path');
  assert.equal(/[\r\n]/.test(input().slice(beforeNativeDrop.length)), false);
  await write(session.id, '\x03');
  await assert.rejects(page.evaluate(({ id, generation }) => window.coilcoil.prepareClaudeCodeAttachments(id, `${generation}-stale`, [
    { kind: 'data', name: 'stale.txt', dataBase64: 'YQ==' },
  ]), { id: session.id, generation: initialGeneration }), /终端|会话|失效|变化/);
  check('原生Electron文件与浏览器文件拖入均经真实SSH上传，完整保留字节并插入转义远端路径，不自动发送；旧终端拒绝附件', true);

  if (process.platform === 'darwin') {
    const guard = preserveMacClipboard(`coil-ssh-image-${Date.now()}`);
    try {
      const png = await app.evaluate(({ nativeImage }) => nativeImage.createFromBitmap(Buffer.alloc(4 * 4 * 4, 0x7f), { width: 4, height: 4 }).toPNG().toString('base64'));
      await guard.writeSyntheticImage(app, png);
      const expected = await app.evaluate(({ clipboard }) => {
        const image = clipboard.readImage();
        return { pixels: image.toBitmap().toString('base64'), size: image.getSize() };
      });
      const previousUploads = new Set(uploads());
      const beforePaste = input();
      await page.locator('.claude-code-terminal textarea.xterm-helper-textarea').focus();
      await page.keyboard.press('Meta+v');
      await until(() => uploads().some(path => !previousUploads.has(path) && path.endsWith('.png')), 'Image-only native clipboard did not upload through actual Cmd+V');
      const imageFile = uploads().find(path => !previousUploads.has(path) && path.endsWith('.png'));
      // Chromium re-encodes the OS image as a File. Compare decoded dimensions
      // and pixels, rather than requiring two PNG encoders' bytes to match.
      const received = await app.evaluate(({ nativeImage }, path) => {
        const image = nativeImage.createFromPath(path);
        return { pixels: image.toBitmap().toString('base64'), size: image.getSize() };
      }, imageFile);
      assert.deepEqual(received, expected, 'The remote screenshot must preserve all original pixels');
      assert.ok(imageFile.startsWith(`${remoteTmp}/`), 'Remote screenshot must live in the remote system temporary directory');
      const dataDir = await app.evaluate(({ app }) => app.getPath('userData'));
      assert.equal(existsSync(join(dataDir, 'claude-code', 'attachments')), false, 'Images must not create a persistent user-data attachment cache');
      await until(() => input().slice(beforePaste.length).includes(`\x1b[200~${imageFile}\x1b[201~`), 'Screenshot did not deliver an unquoted image path in a native bracketed paste');
      assert.equal(/[\r\n]/.test(input().slice(beforePaste.length)), false, 'Pasting a screenshot must not submit the prompt');
      guard.assertOwned();
      await write(session.id, '\x03');
      check('真实macOS纯图片剪贴板经⌘V上传到SSH，图像像素一致并按原生附图格式粘贴，无需另存图片或手填路径', true);
    } finally { guard.restore(); }
  }

  await page.locator('.claude-code-terminal textarea.xterm-helper-textarea').focus();
  await page.keyboard.type('work'); await page.keyboard.press('Enter');
  await waitOutput(session.id, 'WORK_RUNNING');
  await nativeRows.filter({ hasText: 'Official CLI title' }).waitFor();
  await until(async () => (await get(session.id)).session.activity === 'running', 'Remote hooks did not mark the task running');
  await until(async () => await nativeRows.locator('.coil-orbit').count() === 1, 'Remote task work indicator missing');
  const generation = (await get(session.id)).generation;
  check('终端输入跨SSH协议进入实际PTY，远端hook和官方标题同步到侧栏', true);
  await shot('ssh-running');

  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Coil 对话', exact: true }).click();
  await page.locator('.prompt-editor').waitFor();
  await ui.send([{ text: '工具返回：SSH_COIL_COEXIST' }], 'SSH旁边的Coil对话');
  assert.equal((await get(session.id)).generation, generation);
  assert.equal((await get(session.id)).status, 'running');
  await write(session.id, 'done\r');
  await until(async () => (await get(session.id)).status === 'exited', 'Detached remote idle session did not close');
  const remoteEvents = readFileSync(join(fixture, 'remote-events.jsonl'), 'utf8');
  assert.equal((await get(session.id)).error, undefined, `Normal remote completion must not leave an error: ${remoteEvents.replaceAll('\n', ' | ')}`);
  assert.equal(sshCalls().filter(call => call.mode === 'cleanup').length, 0, `Normal remote completion must be confirmed on its original connection: ${remoteEvents.replaceAll('\n', ' | ')}`);
  await until(async () => await nativeRows.locator('[data-process-status="stopped"]').count() === 1, 'Exited remote icon did not become inactive');
  const ordinary = await page.evaluate(cwd => window.coilcoil.request({ type: 'list_sessions', cwd }), paths.projA);
  assert.ok(ordinary.some(item => item.title.includes('SSH旁边的Coil对话')));
  await assertOwned([session.id]);
  check('切换到普通Coil会话保留远端工作，完成后清理远端PTY并将图标标记为停止', true);

  const callsBeforeListing = sshCalls().length;
  await sessions(); await sessions();
  assert.equal(sshCalls().length, callsBeforeListing, 'Listing registered SSH history must not connect or scan remote history');
  await nativeRows.filter({ hasText: 'Official CLI title' }).click();
  await until(async () => {
    const s = await get(session.id);
    return s?.status === 'running' && s.generation !== generation && s.output.includes('CLAUDE_FIXTURE_READY');
  }, 'Remote history did not resume');
  assert.deepEqual(launches()[1].args.slice(0, 2), ['--resume', session.nativeSessionId]);
  assert.equal(sshCalls().filter(call => call.mode === 'start').at(-1).resume, true);
  await until(async () => await nativeRows.locator('[data-process-status="running"]').count() === 1, 'Resumed SSH icon missing');
  assert.equal(await nativeRows.locator('.coil-orbit').count(), 0);
  await assertOwned([session.id]);
  for (const call of sshCalls()) {
    assert.equal(call.alias, 'fixture-ssh');
    assert.ok(call.flags.includes('BatchMode=yes'));
  }
  await shot('ssh-resumed');
  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), session.id);
  await until(async () => (await get(session.id)).status === 'exited', 'Explicit SSH close did not complete');
  assert.equal((await get(session.id)).error, undefined, 'Explicit remote close must not leave an error');
  assert.equal(sshCalls().filter(call => call.mode === 'cleanup').length, 0, 'Explicit remote close must finish on its original connection');
  check('缓存列表不建立SSH连接，准确恢复原远端UUID与主机，直接关闭无需二次连接且外部历史不会导入', true);

  // Reopening after normal compaction must continue the original UUID. An
  // unexpected UUID change is exercised separately as a defensive event only.
  const closedGeneration = (await get(session.id)).generation;
  await nativeRows.filter({ hasText: 'Official CLI title' }).click();
  await until(async () => (await get(session.id))?.status === 'running' && (await get(session.id))?.generation !== closedGeneration, 'SSH compact regression did not start a fresh process');
  await waitOutput(session.id, 'CLAUDE_FIXTURE_READY');
  const compactBefore = (await sessions()).find(item => item.id === session.id);
  assert.ok(compactBefore);
  const compactGeneration = (await get(session.id)).generation;
  await write(session.id, 'compact\r');
  await waitOutput(session.id, `COMPACTED ${session.nativeSessionId}`);
  await assertOwned([session.id]);
  const sameIdCompacted = await get(session.id);
  assert.equal(sameIdCompacted.session.nativeSessionId, session.nativeSessionId);
  assert.equal(sameIdCompacted.generation, compactGeneration);
  assert.equal(sameIdCompacted.session.title, compactBefore.title);
  const oldTranscript = join(officialProject, `${session.nativeSessionId}.jsonl`);
  assert.ok(readFileSync(oldTranscript, 'utf8').includes(`COMPACT_SUMMARY previous=${session.nativeSessionId} current=${session.nativeSessionId}`));
  assert.equal(await nativeRows.count(), 1);
  check('SSH正常compact通过真实Python hook通道保持原生UUID和同一日志，不新建侧栏历史', true);

  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), session.id);
  await until(async () => (await get(session.id)).status === 'exited', 'Compacted SSH process did not stop');
  await nativeRows.filter({ hasText: compactBefore.title }).click();
  await until(async () => (await get(session.id))?.status === 'running' && (await get(session.id))?.generation !== compactGeneration, 'Same-ID compacted SSH history did not resume');
  await waitOutput(session.id, 'CLAUDE_FIXTURE_READY');
  assert.deepEqual(launches().at(-1).args.slice(0, 2), ['--resume', session.nativeSessionId]);
  assert.equal(sshCalls().filter(call => call.mode === 'start').at(-1).id, session.nativeSessionId);
  check('SSH正常compact后从侧栏重开，helper与实际CLI均恢复同一个原生UUID', true);

  const beforeRekey = (await sessions()).find(item => item.id === session.id);
  assert.ok(beforeRekey);
  const beforeRekeyGeneration = (await get(session.id)).generation;
  await write(session.id, 'compact-new-id\r');
  await waitOutput(session.id, `COMPACT_REKEYED ${session.nativeSessionId} `);
  const rekeyed = await get(session.id);
  const currentNativeId = rekeyed.output.match(new RegExp(`COMPACT_REKEYED ${session.nativeSessionId} ([0-9a-f-]{36})`))?.[1];
  assert.ok(currentNativeId, 'Defensive remote compact fixture did not expose its current native UUID');
  assert.equal(rekeyed.session.nativeSessionId, currentNativeId);
  assert.notEqual(rekeyed.session.id, session.id);
  assert.equal(rekeyed.generation, beforeRekeyGeneration);
  const currentId = rekeyed.session.id;
  await until(async () => { const listed = await sessions(); return listed.length === 1 && listed[0].id === currentId && listed[0].nativeSessionId === currentNativeId; }, 'Changed-ID compact retained the old SSH registration');
  await assertOwned([currentId]);
  await until(async () => await nativeRows.count() === 1 && (await nativeRows.first().innerText()).includes(beforeRekey.title), 'Compact continuation duplicated or lost the current SSH sidebar row');
  const continuation = (await sessions())[0];
  assert.equal(continuation.title, beforeRekey.title);
  assert.equal(continuation.createdAt, beforeRekey.createdAt);
  assert.equal(continuation.ssh.hostAlias, 'fixture-ssh');
  assert.equal(continuation.ssh.remoteCwd, canonicalCwd);
  assert.ok(readFileSync(oldTranscript, 'utf8').includes('COMPACT_SUMMARY'), 'Old official remote transcript was deleted');
  assert.ok(readFileSync(join(officialProject, `${currentNativeId}.jsonl`), 'utf8').includes(`COMPACT_SUMMARY previous=${session.nativeSessionId} current=${currentNativeId}`));
  check('SSH容错compact换UUID时仅迁移Coil登记，保留标题与创建时间且不删除旧官方日志', true);

  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), currentId);
  await until(async () => (await get(currentId)).status === 'exited', 'Changed-ID compacted SSH process did not stop');
  await page.reload();
  await nativeRows.filter({ hasText: beforeRekey.title }).click();
  await until(async () => (await get(currentId))?.status === 'running' && (await get(currentId))?.generation !== beforeRekeyGeneration, 'Current compacted SSH registration did not resume after renderer reload');
  await waitOutput(currentId, 'CLAUDE_FIXTURE_READY');
  assert.deepEqual(launches().at(-1).args.slice(0, 2), ['--resume', currentNativeId]);
  assert.equal(sshCalls().filter(call => call.mode === 'start').at(-1).id, currentNativeId);
  assert.equal(sshCalls().filter(call => call.mode === 'start').at(-1).resume, true);
  await assertOwned([currentId]);
  assert.equal((await get(currentId)).session.nativeSessionId, currentNativeId);
  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), currentId);
  await until(async () => (await get(currentId)).status === 'exited', 'Final compacted SSH close did not finish');
  assert.equal((await get(currentId)).error, undefined);
  check('SSH容错compact后刷新再点击当前历史行，实际--resume指向新UUID，旧ID不再可选', true);
  await shot('ssh-compacted-resumed');

  const noHookClosedGeneration = (await get(currentId)).generation;
  await nativeRows.first().click();
  await until(async () => (await get(currentId))?.status === 'running' && (await get(currentId))?.generation !== noHookClosedGeneration, 'SSH transcript-only regression process did not start');
  await waitOutput(currentId, 'CLAUDE_FIXTURE_READY');
  const noHookBefore = (await sessions())[0];
  const noHookTranscript = join(officialProject, `${currentNativeId}.jsonl`);
  const hooksBefore = readFileSync(join(config, 'hooks.jsonl'), 'utf8');
  await write(currentId, 'continue-without-hook\r');
  const linkRecords = () => readFileSync(noHookTranscript, 'utf8').trim().split('\n').map(JSON.parse);
  await until(() => linkRecords().some(record => record.type === 'continued-in' && record.continuedInSessionId), 'Remote current transcript did not record continued-in');
  const linkedNativeId = linkRecords().filter(record => record.type === 'continued-in').at(-1).continuedInSessionId;
  const linkedPath = join(officialProject, `${linkedNativeId}.jsonl`);
  await until(() => { try { return readFileSync(linkedPath, 'utf8').includes(`LATEST_ASSISTANT_AFTER_NO_HOOK_CONTINUATION ${linkedNativeId}`); } catch { return false; } }, 'Remote continuation lacks a real post-link assistant response');
  await write(currentId, 'POST_CONTINUATION_ONLY\r');
  await until(() => readFileSync(linkedPath, 'utf8').includes('POST_CONTINUATION_ONLY'), 'Later remote input did not reach the new transcript');
  assert.equal(readFileSync(noHookTranscript, 'utf8').includes('POST_CONTINUATION_ONLY'), false);
  assert.equal(readFileSync(join(config, 'hooks.jsonl'), 'utf8'), hooksBefore, 'Remote transcript-only fixture unexpectedly sent a lifecycle hook');
  // Close immediately using the UI's old scoped handle. The final read/resume
  // path must resolve the continuation, even before the 2-second scan fires.
  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), currentId);
  const noHookLaunches = launches().length;
  await page.reload();
  await nativeRows.filter({ hasText: noHookBefore.title }).click();
  await until(() => launches().length > noHookLaunches, 'Remote transcript-only continuation did not reopen');
  assert.deepEqual(launches().at(-1).args.slice(0, 2), ['--resume', linkedNativeId], 'SSH restart used the stale UUID after native continuation without hooks');
  // A remote bootstrap may receive the old registered handle and resolve its
  // transcript link remotely. The actual CLI argv and returned current identity
  // are authoritative; requiring the bootstrap input to be B would miss that.
  assert.equal(sshCalls().filter(call => call.mode === 'start').at(-1).resume, true);
  await until(async () => (await sessions()).length === 1 && (await sessions())[0].nativeSessionId === linkedNativeId, 'SSH sidebar or registry did not migrate the transcript-only native UUID');
  const linked = (await sessions())[0];
  await waitOutput(linked.id, `RESTORED_LATEST_CONTENT ${linkedNativeId}`);
  await assertOwned([linked.id]);
  assert.notEqual(linked.id, currentId);
  assert.equal(linked.title, noHookBefore.title);
  assert.equal(linked.createdAt, noHookBefore.createdAt);
  assert.equal(linked.ssh.hostAlias, 'fixture-ssh');
  assert.equal(linked.ssh.remoteCwd, canonicalCwd);
  const noHookDataDir = await app.evaluate(({ app }) => app.getPath('userData'));
  await until(() => { const saved = JSON.parse(readFileSync(join(noHookDataDir, 'claude-code', 'owned-sessions.json'), 'utf8')); return saved.sessions.some(item => item.nativeSessionId === linkedNativeId) && !saved.sessions.some(item => item.id === currentId); }, 'Persisted SSH entry still points to the pre-continuation UUID');
  assert.ok(readFileSync(noHookTranscript, 'utf8').includes(`"continuedInSessionId":"${linkedNativeId}"`));
  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), linked.id);
  check('SSH没有生命周期hook时也从continued-in恢复当前原生UUID与最新内容，重载侧栏和持久登记均不退回旧日志', true);
  await shot('ssh-transcript-only-continuation');
}
