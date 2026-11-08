import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openRemoteClient } from '../harness.mjs';

export const description = '原生 Claude CLI：仅展示Coil登记会话、整页终端、官方标题、切换保活和精确恢复';
const fixture = mkdtempSync(join(tmpdir(), 'coil-claude-fixture-'));
const executable = join(fixture, 'claude');
const script = join(fixture, 'fixture.cjs');
copyFileSync(new URL('../fixtures/claude-code.cjs', import.meta.url), script);
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
chmodSync(executable, 0o700);
process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
export const launchOptions = { remote: true, env: { COILCOIL_CLAUDE_EXECUTABLE: executable, CLAUDE_CONFIG_DIR: fixture, CLAUDECODE: '1' } };

export async function run({ app, page, paths, remotePort, ui, check, shot }) {
  paths = Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, realpathSync(path)]));
  // A real official transcript in the same workspace is not a Coil-owned session.
  // Seed it before creating anything through Coil so broad history imports fail.
  const externalId = 'e1750000-0000-4000-8000-000000000001';
  const externalTitle = 'EXTERNAL_CLAUDE_MUST_STAY_OUTSIDE_COIL';
  const officialProject = join(fixture, 'projects', paths.projA.replace(/[^a-zA-Z0-9-]/g, '-'));
  mkdirSync(officialProject, { recursive: true });
  const externalTranscript = join(officialProject, `${externalId}.jsonl`);
  writeFileSync(externalTranscript, [
    { type: 'user', sessionId: externalId, cwd: paths.projA, timestamp: new Date().toISOString(), message: { content: 'Conversation started outside Coil' } },
    { type: 'custom-title', sessionId: externalId, customTitle: externalTitle },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15_000;
    while (!await predicate()) {
      assert.ok(Date.now() < deadline, label);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const launches = () => readFileSync(join(fixture, 'launches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const terminal = page.getByRole('region', { name: 'Claude Code 会话', exact: true });
  const get = id => page.evaluate(id => window.coilcoil.getClaudeCodeTerminal(id), id);
  const write = (id, data) => page.evaluate(({ id, data }) => window.coilcoil.writeClaudeCodeTerminal(id, data), { id, data });
  const waitOutput = (id, text) => until(async () => (await get(id))?.output.includes(text), `Missing PTY output: ${text}`);
  const pick = async name => page.locator('.conversation-row').filter({ hasText: name }).first().click();
  const nativeSessions = () => page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA);
  const assertOwnedSessions = async expectedIds => {
    const listed = await nativeSessions();
    assert.deepEqual(listed.map(session => session.id).sort(), [...expectedIds].sort(), 'Only Coil-registered native IDs belong in the workspace list');
    assert.equal(await page.locator('.conversation-row').filter({ hasText: externalTitle }).count(), 0, 'External official history leaked into the sidebar');
    return listed;
  };
  const workspaceTree = page.locator('.project-tree').filter({ has: page.getByRole('button', { name: '在 projA 中新建对话', exact: true }) });
  const workspaceRows = workspaceTree.locator('.conversation-row');
  const nativeRows = workspaceRows.filter({ has: page.locator('.conversation-engine-icon') });
  const assertWorkIndicators = async running => {
    await until(async () => await nativeRows.locator('.coil-orbit').count() === Number(running)
      && await workspaceTree.locator('.project-activity-slot .coil-orbit').count() === Number(running),
    `Expected native and workspace work indicators to be ${running ? 'active' : 'quiet'}`);
  };
  const assertProcessIcon = async (name, expected) => {
    const icon = (name ? nativeRows.filter({ hasText: name }) : nativeRows).first().locator('.conversation-engine-icon');
    await until(async () => await icon.getAttribute('data-process-status') === expected,
      `Expected ${name} icon process status ${expected}`);
    const color = await icon.evaluate(element => getComputedStyle(element).color);
    const [red, green, blue] = color.match(/\d+/g).map(Number);
    if (expected === 'stopped') assert.ok(Math.max(red, green, blue) - Math.min(red, green, blue) < 5, `Stopped icon must be gray: ${color}`);
    else assert.ok(red - blue > 30 && green > blue, `Live icon must keep its warm brand color: ${color}`);
  };
  const available = await page.evaluate(() => window.coilcoil.getClaudeCodeAvailability());
  assert.equal(available.available, true, available.reason);
  await assertOwnedSessions([]);
  check('同项目已有外部Claude历史和标题，也不会导入Coil列表', true);
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
  const menuColors = await page.locator('.new-conversation-menu').evaluate(element => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, foreground: style.color };
  });
  const gray = value => Number(value.match(/\d+/)?.[0]);
  assert.ok(gray(menuColors.background) - gray(menuColors.foreground) > 100, JSON.stringify(menuColors));
  check('新建菜单在浅色主题中保持清晰对比', true);
  const darkColors = await page.locator('.new-conversation-menu').evaluate(element => {
    const root = document.documentElement;
    const previous = root.getAttribute('data-theme');
    root.setAttribute('data-theme', 'dark');
    const style = getComputedStyle(element);
    const result = { background: style.backgroundColor, foreground: style.color };
    if (previous === null) root.removeAttribute('data-theme'); else root.setAttribute('data-theme', previous);
    return result;
  });
  assert.ok(gray(darkColors.foreground) - gray(darkColors.background) > 100, JSON.stringify(darkColors));
  check('新建菜单在深色主题中保持清晰对比', true);
  await page.getByRole('menuitem', { name: 'Claude Code', exact: true }).click();
  await terminal.waitFor();
  await until(async () => (await page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA)).length === 1, 'Native history missing');
  const [session] = await page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA);
  assert.ok(session, 'Created native session disappeared from the workspace history');
  assert.notEqual(session.id, externalId);
  await assertOwnedSessions([session.id]);
  await waitOutput(session.id, 'CLAUDE_FIXTURE_READY');
  const first = await get(session.id);
  assert.equal(first.status, 'running');
  assert.equal(launches().length, 1);
  check('检测官方CLI后可从Workspace创建整页终端会话', true);
  assert.equal(first.session.activity, 'starting');
  await assertWorkIndicators(false);
  assert.equal(await nativeRows.locator('.conversation-unread').count(), 0);
  check('CLI已启动但未提交任务时，会话和工作区均不显示工作动画或新回复标记', true);
  assert.equal(first.session.processStatus, 'running');
  await assertProcessIcon(undefined, 'running');
  check('已启动但待机的CLI保留正常黄色图标，无需文字状态标签', true);
  await write(session.id, '\u0000');

  // Exercise actual xterm keyboard input, not just the IPC write path.
  await page.locator('.claude-code-terminal textarea.xterm-helper-textarea').focus();
  await page.keyboard.type('work');
  await page.keyboard.press('Enter');
  await waitOutput(session.id, 'WORK_RUNNING');
  await page.getByText('Official CLI title', { exact: true }).first().waitFor();
  assert.equal((await get(session.id)).session.activity, 'running');
  check('终端输入直达PTY，官方自动标题和运行状态同步', true);
  await assertWorkIndicators(true);
  check('真正提交任务后，会话和工作区同时显示工作动画', true);
  await shot('native-terminal');

  await ui.newConversation('projA');
  assert.equal(await terminal.count(), 0);
  await ui.send([{ text: '工具返回：COIL_REMAINS_WORKING' }], 'Coil并行回归');
  await page.getByText('工具返回：COIL_REMAINS_WORKING', { exact: true }).waitFor();
  check('Claude运行时切到Coil仍可正常发送并接收消息', true);
  const coilSessions = await page.evaluate(cwd => window.coilcoil.request({ type: 'list_sessions', cwd }), paths.projA);
  const ordinary = coilSessions.find(item => item.title.includes('Coil并行回归'));
  assert.ok(ordinary, 'Ordinary Coil conversation missing from the same workspace');
  assert.notEqual(ordinary.engine, 'claude-code');
  await workspaceRows.filter({ hasText: 'Coil并行回归' }).first().waitFor();
  assert.equal(await workspaceRows.filter({ hasText: 'Official CLI title' }).count(), 1);
  await assertOwnedSessions([session.id]);
  check('同一Workspace保留普通Coil对话和登记的Claude对话，两类列表互不覆盖', true);
  assert.equal((await get(session.id)).generation, first.generation);
  assert.equal((await get(session.id)).status, 'running');
  await pick('Official CLI title');
  await terminal.waitFor();
  assert.equal((await get(session.id)).generation, first.generation);
  assert.equal(launches().length, 1);
  check('运行中切换Coil对话再返回，复用同一PTY进程', true);

  await write(session.id, 'background\r');
  await waitOutput(session.id, 'BACKGROUND_ACTIVE');
  await ui.newConversation('projB');
  assert.equal((await get(session.id)).status, 'running');
  assert.equal((await get(session.id)).session.activity, 'waiting');
  check('后台任务存在时，idle通知不会误关进程', true);
  await assertWorkIndicators(false);
  check('后台监控等待保持进程存活，同时停止会话和工作区的工作动画', true);
  await assertProcessIcon('Official CLI title', 'running');
  await write(session.id, 'done\r');
  await until(async () => (await get(session.id))?.status === 'exited', 'Idle native process did not exit');
  check('离开后收到官方空闲确认，自动退出原生进程', true);
  assert.equal((await get(session.id)).session.processStatus, 'stopped');
  await assertProcessIcon('Official CLI title', 'stopped');
  check('进程退出后保留历史，会话图标变灰表示当前未启动', true);
  await shot('native-process-stopped');

  await pick('Official CLI title');
  await terminal.waitFor();
  await until(async () => {
    const value = await get(session.id);
    return value?.status === 'running' && value.generation !== first.generation && value.output.includes('CLAUDE_FIXTURE_READY');
  }, 'Native process did not resume');
  assert.deepEqual(launches()[1].args.slice(0, 2), ['--resume', session.id]);
  check('重新打开准确使用 --resume 原会话ID', true);
  await assertWorkIndicators(false);
  assert.equal(await nativeRows.locator('.conversation-unread').count(), 0);
  check('恢复历史会话等待输入时，不把待机显示为工作中或未读完成', true);
  await assertProcessIcon('Official CLI title', 'running');
  check('再次打开原会话，实际PTY启动后图标恢复正常黄色', true);

  const resumed = await get(session.id);
  await write(session.id, 'fork\r');
  await waitOutput(session.id, 'FORKED');
  const forked = await get(session.id);
  assert.notEqual(forked.session.id, session.id);
  assert.equal(forked.generation, resumed.generation);
  await page.locator('.claude-code-terminal textarea.xterm-helper-textarea').focus();
  await page.keyboard.type('work');
  await page.keyboard.press('Enter');
  await until(async () => (await get(forked.session.id))?.session.activity === 'running', 'Forked native input was not delivered');
  check('原生fork换ID后界面继续绑定同一PTY且输入有效', true);
  await assertOwnedSessions([session.id, forked.session.id]);
  await until(async () => await workspaceRows.filter({ hasText: 'Official CLI title' }).count() === 2, 'Original and forked native rows were not both retained');
  assert.equal(await workspaceRows.filter({ hasText: 'Coil并行回归' }).count(), 1);
  check('原生fork后旧ID和新ID都保留登记，普通Coil对话仍在同一列表', true);
  const forkIcons = workspaceRows.filter({ hasText: 'Official CLI title' }).locator('.conversation-engine-icon');
  await until(async () => await forkIcons.evaluateAll(elements => elements.filter(el => el.dataset.processStatus === 'running').length) === 1
    && await forkIcons.evaluateAll(elements => elements.filter(el => el.dataset.processStatus === 'stopped').length) === 1,
  'Fork must move process ownership to the new session without coloring the old history as live');
  check('原生fork后，旧历史灰色、新进程正常黄色，只标记实际持有进程的会话', true);
  await shot('native-resumed');

  await write(forked.session.id, 'done\r');
  await until(async () => (await get(forked.session.id))?.session.activity === 'idle', 'Visible session did not become idle');
  await assertWorkIndicators(false);
  check('任务完成进入空闲后，工作动画同步停止', true);
  const remote = await openRemoteClient({ app, page, remotePort });
  assert.equal((await get(forked.session.id)).status, 'running');
  check('远程端打开普通工作区不会关闭桌面仍可见的空闲CLI', true);
  const attached = await remote.evaluate(({ cwd, id }) => window.coilcoil.openClaudeCodeSession(cwd, id), { cwd: paths.projA, id: forked.session.id });
  assert.equal(attached.generation, forked.generation);
  await ui.newConversation('projB');
  assert.equal((await get(forked.session.id)).status, 'running');
  await remote.evaluate(() => window.coilcoil.deactivateClaudeCodeSession());
  await until(async () => (await get(forked.session.id))?.status === 'exited', 'Last viewer detach did not close idle CLI');
  check('多视图共享同一CLI，最后一个视图离开后才回收', true);
  const remotelyResumed = await remote.evaluate(({ cwd, id }) => window.coilcoil.openClaudeCodeSession(cwd, id), { cwd: paths.projA, id: forked.session.id });
  await waitOutput(forked.session.id, 'CLAUDE_FIXTURE_READY');
  await remote.evaluate(id => window.coilcoil.writeClaudeCodeTerminal(id, 'done\r'), forked.session.id);
  await waitOutput(forked.session.id, 'READY_FOR_INPUT');
  assert.notEqual(remotelyResumed.generation, forked.generation);
  await remote.close();
  await until(async () => (await get(forked.session.id))?.status === 'exited', 'Disconnected remote viewer left an idle CLI attached');
  check('远程连接断开释放自身视图，空闲进程正常清理', true);
  appendFileSync(externalTranscript, JSON.stringify({ type: 'custom-title', sessionId: externalId, customTitle: `${externalTitle}_RENAMED` }) + '\n');
  await assertOwnedSessions([session.id, forked.session.id]);
  const finalCoilSessions = await page.evaluate(cwd => window.coilcoil.request({ type: 'list_sessions', cwd }), paths.projA);
  assert.ok(finalCoilSessions.some(item => item.id === ordinary.id), 'Coil history was lost after native resume/fork/remote detach');
  check('外部历史改名及原生恢复、远程释放后，列表仍严格保留Coil登记范围', true);

  // Compact is a continuation, independently of fork's separate-history rules.
  const beforeCompactIds = (await nativeSessions()).map(item => item.id);
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude Code', exact: true }).click();
  await terminal.waitFor();
  await until(async () => (await nativeSessions()).some(item => !beforeCompactIds.includes(item.id)), 'Compact regression session was not registered');
  const compactSession = (await nativeSessions()).find(item => !beforeCompactIds.includes(item.id));
  assert.ok(compactSession, 'Compact regression session missing');
  await waitOutput(compactSession.id, 'CLAUDE_FIXTURE_READY');
  await write(compactSession.id, 'work\r');
  await waitOutput(compactSession.id, 'WORK_RUNNING');
  await write(compactSession.id, 'done\r');
  await waitOutput(compactSession.id, 'READY_FOR_INPUT');
  const compactBefore = (await nativeSessions()).find(item => item.id === compactSession.id);
  assert.ok(compactBefore);
  const compactGeneration = (await get(compactSession.id)).generation;
  const expectedBeforeIds = [...beforeCompactIds, compactSession.id];
  await write(compactSession.id, 'compact\r');
  await waitOutput(compactSession.id, `COMPACTED ${compactSession.id}`);
  await assertOwnedSessions(expectedBeforeIds);
  const sameIdCompacted = await get(compactSession.id);
  assert.equal(sameIdCompacted.session.id, compactSession.id);
  assert.equal(sameIdCompacted.generation, compactGeneration);
  const compactTranscript = (await nativeSessions()).find(item => item.id === compactSession.id).path;
  assert.ok(readFileSync(compactTranscript, 'utf8').includes(`COMPACT_SUMMARY previous=${compactSession.id} current=${compactSession.id}`));
  assert.equal(sameIdCompacted.session.title, compactBefore.title);
  check('正常compact保留当前UUID、原生进程与同一官方日志，侧栏不新增旧会话副本', true);

  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), compactSession.id);
  await until(async () => (await get(compactSession.id)).status === 'exited', 'Same-ID compact session did not stop');
  await workspaceTree.locator('.conversation-row.active').click();
  await until(async () => (await get(compactSession.id))?.status === 'running' && (await get(compactSession.id))?.generation !== compactGeneration, 'Same-ID compact history did not reopen');
  await waitOutput(compactSession.id, 'CLAUDE_FIXTURE_READY');
  assert.deepEqual(launches().at(-1).args.slice(0, 2), ['--resume', compactSession.id]);
  check('正常compact后从侧栏重新打开仍准确恢复同一原生UUID', true);

  const beforeRekey = (await nativeSessions()).find(item => item.id === compactSession.id);
  assert.ok(beforeRekey);
  const beforeRekeyGeneration = (await get(compactSession.id)).generation;
  await write(compactSession.id, 'compact-new-id\r');
  await waitOutput(compactSession.id, `COMPACT_REKEYED ${compactSession.id} `);
  const rekeyed = await get(compactSession.id);
  const currentId = rekeyed.output.match(new RegExp(`COMPACT_REKEYED ${compactSession.id} ([0-9a-f-]{36})`))?.[1];
  assert.ok(currentId, 'Defensive compact fixture did not report the current UUID');
  await until(async () => (await nativeSessions()).some(item => item.id === currentId) && !(await nativeSessions()).some(item => item.id === compactSession.id), 'Changed-ID compact did not atomically migrate the Coil registration');
  assert.equal(rekeyed.session.id, currentId);
  assert.equal(rekeyed.generation, beforeRekeyGeneration);
  await assertOwnedSessions([...beforeCompactIds, currentId]);
  await until(async () => await nativeRows.count() === expectedBeforeIds.length, 'Changed-ID compact left a duplicate old sidebar row');
  const continuation = (await nativeSessions()).find(item => item.id === currentId);
  assert.equal(continuation.title, beforeRekey.title);
  assert.equal(continuation.createdAt, beforeRekey.createdAt);
  assert.ok(readFileSync(compactTranscript, 'utf8').includes('COMPACT_SUMMARY'), 'Old official transcript must remain on disk');
  assert.ok(readFileSync(continuation.path, 'utf8').includes(`COMPACT_SUMMARY previous=${compactSession.id} current=${currentId}`));
  await until(async () => await workspaceTree.locator('.conversation-row.active').count() === 1, 'Current compact continuation lost its active sidebar binding');
  assert.ok((await workspaceTree.locator('.conversation-row.active').innerText()).includes(beforeRekey.title));
  check('容错compact换UUID时仅迁移Coil当前登记，原标题和创建时间保留，旧官方日志不删除', true);

  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), currentId);
  await until(async () => (await get(currentId)).status === 'exited', 'Compact continuation did not stop');
  await workspaceTree.locator('.conversation-row.active').click();
  await until(async () => (await get(currentId))?.status === 'running' && (await get(currentId))?.generation !== beforeRekeyGeneration, 'Current compact continuation did not reopen');
  await waitOutput(currentId, 'CLAUDE_FIXTURE_READY');
  assert.deepEqual(launches().at(-1).args.slice(0, 2), ['--resume', currentId]);
  assert.equal((await get(currentId)).session.id, currentId);
  check('容错compact后再次点击当前侧栏行，传给CLI的--resume为新的原生UUID而非旧ID', true);
  await shot('native-compacted-resumed');

  // A native continuation can leave only a transcript link, with no hook. Do
  // not wait for the periodic metadata timer before closing the old UI handle.
  const noHookTitle = 'Local transcript-only continuation';
  const noHookBefore = (await nativeSessions()).find(item => item.id === currentId);
  assert.ok(noHookBefore);
  appendFileSync(noHookBefore.path, JSON.stringify({ type: 'custom-title', sessionId: currentId, cwd: paths.projA, customTitle: noHookTitle, timestamp: new Date().toISOString() }) + '\n');
  await until(async () => (await nativeSessions()).find(item => item.id === currentId)?.title === noHookTitle, 'Synthetic continuation title did not reach the registered session');
  const hooksBefore = readFileSync(join(fixture, 'hooks.jsonl'), 'utf8');
  await write(currentId, 'continue-without-hook\r');
  const linkedRecords = () => readFileSync(noHookBefore.path, 'utf8').trim().split('\n').map(JSON.parse);
  await until(() => linkedRecords().some(record => record.type === 'continued-in' && record.continuedInSessionId), 'Native continuation did not append its only identity evidence');
  const linkedId = linkedRecords().filter(record => record.type === 'continued-in').at(-1).continuedInSessionId;
  const linkedPath = join(officialProject, `${linkedId}.jsonl`);
  await until(() => { try { return readFileSync(linkedPath, 'utf8').includes(`LATEST_ASSISTANT_AFTER_NO_HOOK_CONTINUATION ${linkedId}`); } catch { return false; } }, 'Current native transcript did not receive its first post-continuation response');
  await write(currentId, 'POST_CONTINUATION_ONLY\r');
  await until(() => readFileSync(linkedPath, 'utf8').includes('POST_CONTINUATION_ONLY'), 'Post-continuation input was written to the wrong transcript');
  assert.equal(readFileSync(noHookBefore.path, 'utf8').includes('POST_CONTINUATION_ONLY'), false);
  assert.equal(readFileSync(join(fixture, 'hooks.jsonl'), 'utf8'), hooksBefore, 'Transcript-only regression accidentally sent a lifecycle hook');
  await page.evaluate(id => window.coilcoil.closeClaudeCodeSession(id), currentId);
  const noHookLaunches = launches().length;
  await page.reload();
  await workspaceRows.filter({ hasText: noHookTitle }).click();
  await until(() => launches().length > noHookLaunches, 'Transcript-only continuation history did not relaunch');
  assert.deepEqual(launches().at(-1).args.slice(0, 2), ['--resume', linkedId], 'Reopening after a missing hook must not restore the stale native UUID');
  await waitOutput(linkedId, `RESTORED_LATEST_CONTENT ${linkedId}`);
  await assertOwnedSessions([...beforeCompactIds, linkedId]);
  const linked = (await nativeSessions()).find(item => item.id === linkedId);
  assert.equal(linked.title, noHookTitle);
  assert.equal(linked.createdAt, noHookBefore.createdAt);
  assert.equal((await get(linkedId)).session.id, linkedId);
  assert.equal((await get(linkedId)).session.processStatus, 'running');
  const dataDir = await app.evaluate(({ app }) => app.getPath('userData'));
  await until(() => { const saved = JSON.parse(readFileSync(join(dataDir, 'claude-code', 'owned-sessions.json'), 'utf8')); return saved.sessions.some(item => item.id === linkedId) && !saved.sessions.some(item => item.id === currentId); }, 'Durable registry retained the old transcript-only continuation UUID');
  assert.ok(readFileSync(noHookBefore.path, 'utf8').includes(`"continuedInSessionId":"${linkedId}"`), 'The old official transcript must stay intact');
  check('没有任何hook时，仅凭原日志continued-in续接关闭后重开，CLI实际恢复新UUID和最新内容，刷新与持久登记都不回旧ID', true);
  await shot('native-transcript-only-continuation');
}
