import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openRemoteClient } from '../harness.mjs';

export const description = '手动全局用量统计：不自动扫描、点击刷新、跨来源去重、完整图表与筛选';
const fixture = mkdtempSync(join(tmpdir(), 'coil-global-usage-'));
const roots = ['claude-code', 'coil', 'pi', 'codex', 'gemini', 'opencode'].map(source => ({ source, path: join(fixture, source) }));
const pathFor = source => roots.find(root => root.source === source).path;
const stamp = days => { const date = new Date(); date.setDate(date.getDate() - days); date.setHours(12, 0, 0, 0); return date.toISOString(); };
const jsonl = records => records.map(record => JSON.stringify(record)).join('\n') + '\n';
const write = (path, records) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, jsonl(records)); };
for (const root of roots) mkdirSync(root.path, { recursive: true });
const external = '11111111-1111-4111-8111-111111111111';
const claude = (id, input, output, at = stamp(0)) => ({ type: 'assistant', sessionId: external,
  cwd: '/external/project-not-mounted-in-coil', timestamp: at,
  message: { id, model: 'claude-sonnet-4-5', stop_reason: 'end_turn', usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 } } });
write(join(pathFor('claude-code'), 'unregistered-project', external + '.jsonl'), [claude('main-request', 1000, 100), claude('main-request', 1000, 200)]);
write(join(pathFor('claude-code'), 'unregistered-project', external, 'subagents', 'agent-one.jsonl'), [claude('child-request', 400, 100, stamp(1))]);
write(join(pathFor('claude-code'), 'old-project', 'old.jsonl'), [claude('old-request', 100, 50, stamp(40))]);
const piMessage = (id, sessionId, source, days, usage) => [
  { type: 'session', id: sessionId, cwd: `/external/${source}-project`, timestamp: stamp(days) },
  { type: 'message', id, timestamp: stamp(days), message: { role: 'assistant', provider: 'fixture-provider', model: 'fixture-model', timestamp: Date.parse(stamp(days)), usage } },
];
const coilRecords = piMessage('coil-request', 'coil-external', 'coil', 2, { input: 300, output: 100, cacheRead: 200, cacheWrite: 0, totalTokens: 600, cost: { total: .42 } });
write(join(pathFor('coil'), 'not-mounted', 'main.jsonl'), coilRecords);
write(join(pathFor('coil'), 'archived', 'copied-fork.jsonl'), [{ ...coilRecords[0], id: 'copy-fork' }, coilRecords[1]]);
write(join(pathFor('pi'), 'project', 'pi.jsonl'), piMessage('pi-request', 'pi-external', 'pi', 3, { input: 50, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 75, cost: { total: .02 } }));
write(join(pathFor('codex'), '2026', 'rollout-test.jsonl'), [
  { type: 'session_meta', timestamp: stamp(4), payload: { id: 'codex-external', cwd: '/external/codex-project', timestamp: stamp(4), model_provider: 'openai' } },
  { type: 'turn_context', timestamp: stamp(4), payload: { model: 'gpt-5', cwd: '/external/codex-project' } },
  { type: 'event_msg', timestamp: stamp(4), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200 } } } },
  { type: 'event_msg', timestamp: stamp(4), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200 } } } },
]);
writeFileSync(join(pathFor('gemini'), 'session-fixture.json'), JSON.stringify({ sessionId: 'gemini-external', projectHash: 'external-project', startTime: stamp(5), messages: [
  { id: 'gemini-request', type: 'gemini', timestamp: stamp(5), model: 'gemini-2.5-pro', tokens: { input: 400, output: 70, cached: 100, thoughts: 30, total: 500 } },
] }));
writeFileSync(join(pathFor('opencode'), 'message.json'), JSON.stringify({ id: 'opencode-request', sessionID: 'opencode-external', role: 'assistant',
  time: { created: Date.parse(stamp(6)), completed: Date.parse(stamp(6)) + 5000 }, providerID: 'anthropic', modelID: 'claude-sonnet-4-5',
  directory: '/external/opencode-project', tokens: { input: 200, output: 100, reasoning: 0, cache: { read: 100, write: 0 } }, cost: .1 }));
process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
export const launchOptions = { projects: ['projA'], remote: true, env: { COILCOIL_USAGE_ROOTS: JSON.stringify(roots), COILCOIL_USAGE_DISABLE_DEFAULT_ROOTS: '1' } };

export async function run({ app, page, paths, remotePort, ui, check, shot }) {
  const until = async (predicate, label) => { const deadline = Date.now() + 30_000; while (!await predicate()) { assert.ok(Date.now() < deadline, label); await new Promise(resolve => setTimeout(resolve, 80)); } };
  await page.clock.install();
  await page.reload();
  await page.getByRole('button', { name: '用量统计', exact: true }).waitFor();
  await page.getByRole('button', { name: '用量统计', exact: true }).click();
  const dashboard = page.getByRole('region', { name: '全局用量统计', exact: true });
  await dashboard.waitFor();
  await dashboard.getByText('尚未刷新统计', { exact: true }).waitFor();
  assert.equal(await dashboard.getByRole('button', { name: '用量自动刷新间隔', exact: true }).count(), 0);
  const initial = await page.evaluate(() => window.coilcoil.getUsageStatistics());
  assert.equal(initial.summary.requests, 0);
  assert.equal(initial.hasSnapshot, false);
  assert.equal(initial.refreshing, false);
  await dashboard.getByRole('button', { name: 'Coil 产生的用量', exact: true }).click();
  assert.equal((await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil' }))).hasSnapshot, false);
  await dashboard.getByRole('button', { name: '本机全部用量', exact: true }).click();
  await dashboard.getByText('尚未刷新统计', { exact: true }).waitFor();
  check('首次打开与范围切换只读缓存，本机和Coil均不自动扫描，旧自动刷新选择器已移除', true);
  await dashboard.getByRole('button', { name: '刷新', exact: true }).click();
  let stats;
  await until(async () => { stats = await page.evaluate(() => window.coilcoil.getUsageStatistics()); return !stats.refreshing && stats.summary.requests >= 8; }, 'Global historical statistics did not finish scanning');
  assert.deepEqual(new Set(stats.sources.map(source => source.name)), new Set(roots.map(root => root.source)));
  assert.equal(stats.summary.requests, 8, 'Forked messages or repeated snapshots were charged twice');
  assert.equal(stats.summary.totalTokens, 6425);
  assert.ok(stats.requests.items.some(request => request.subagent));
  assert.equal((await page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA)).length, 0);
  check('点击刷新后采集6类历史，包含未登记会话、归档与子代理；不导入侧栏、不重复计费', true);

  await page.getByRole('button', { name: '全部', exact: true }).click();
  await until(async () => await dashboard.locator('.usage-summary-card[title*="6,425"]').count() > 0, 'All-time total is missing');
  await dashboard.getByRole('img', { name: '每日 Token 分类趋势图', exact: true }).waitFor();
  await dashboard.getByRole('img', { name: 'Token 分类占比环形图', exact: true }).waitFor();
  await dashboard.getByRole('img', { name: /年每日Token活跃度热力图/ }).waitFor();
  await dashboard.getByRole('heading', { name: '模型用量', exact: true }).waitFor();
  check('独立统计页展示累计卡片、分类堆叠趋势、年度热力图、环形构成和模型分布', true);
  await shot('global-usage-overview');

  const filtered = await page.evaluate(() => window.coilcoil.getUsageStatistics({ source: 'claude-code', pageSize: 1, sort: 'tokens', order: 'desc' }));
  assert.equal(filtered.summary.requests, 3);
  assert.equal(filtered.requests.items.length, 1);
  assert.equal(filtered.requests.total, 3);
  assert.equal(filtered.summary.totalTokens, 3650);
  check('日期/来源筛选与分页由全局索引统一查询，摘要和明细使用同一口径', true);

  await page.getByRole('button', { name: 'Coil 产生的用量', exact: true }).click();
  const software = await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil' }));
  assert.equal(software.summary.requests, 1);
  assert.equal(software.summary.totalTokens, 600);
  assert.ok(software.requests.items.every(request => request.origin === 'coil'));
  await until(async () => await dashboard.locator('.usage-summary-card[title*="600"]').count() > 0, 'Coil-only scope did not change the dashboard');
  check('顶层范围切换区分本机全部与Coil产生，所有统计不混用外部请求', true);
  await shot('coil-usage-scope');
  await page.getByRole('button', { name: '本机全部用量', exact: true }).click();

  const remote = await openRemoteClient({ app, page, remotePort });
  await remote.getByRole('button', { name: '用量统计', exact: true }).click();
  await remote.getByRole('region', { name: '全局用量统计', exact: true }).waitFor();
  const remoteStats = await remote.evaluate(() => window.coilcoil.getUsageStatistics());
  assert.equal(remoteStats.summary.totalTokens, stats.summary.totalTokens);
  await remote.close();
  check('远程浏览器可打开同一全局统计页并查询相同历史总量', true);

  await page.getByRole('button', { name: '数据来源', exact: true }).click();
  await until(async () => (await dashboard.innerText()).includes(pathFor('claude-code')), 'Source root inventory is missing');
  check('数据来源面板列出实际扫描目录及状态，支持额外日志目录', true);

  await ui.newConversation('projA');
  const dataDir = await app.evaluate(({ app }) => app.getPath('userData'));
  await page.evaluate(path => window.coilcoil.addUsageStatisticsRoot(path, 'coil'), join(dataDir, 'sessions'));
  await ui.send([{ text: '工具返回：用量账本回归回复' }], 'Coil请求独立记账');
  let recorded;
  await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil', refresh: true }));
  const ledgerRecords = () => new Map(readFileSync(join(dataDir, 'usage-ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => {
    const row = JSON.parse(line); return [row.dedupKey ?? row.id, row];
  }));
  await until(async () => {
    recorded = await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil' }));
    if (recorded.refreshing || recorded.summary.requests < 2) return false;
    if (recorded.summary.requests !== 1 + ledgerRecords().size) {
      await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil', refresh: true }));
      return false;
    }
    return true;
  }, 'A real Coil provider request did not enter the accounting ledger');
  assert.equal(recorded.summary.requests, 1 + ledgerRecords().size, 'The response ledger and conversation history charged the same request twice');
  const sessions = await page.evaluate(cwd => window.coilcoil.request({ type: 'list_sessions', cwd }), paths.projA);
  const generated = sessions.find(session => session.title.includes('Coil请求独立记账'));
  assert.ok(generated);
  await page.evaluate(({ cwd, sessionPath }) => window.coilcoil.request({ type: 'delete_session', cwd, sessionPath }), { cwd: paths.projA, sessionPath: generated.path });
  await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil', refresh: true }));
  let retained;
  await until(async () => { retained = await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil' })); return !retained.refreshing; }, 'Post-deletion statistics refresh did not finish');
  assert.ok(retained.summary.requests >= recorded.summary.requests);
  assert.ok(retained.summary.totalTokens >= recorded.summary.totalTokens);
  assert.ok(recorded.requests.items.every(request => retained.requests.items.some(item => item.id === request.id)));
  check('每次经Coil的真实请求单独记账，删除对话后Token统计仍保留', true);

  const beforeMachine = await page.evaluate(() => window.coilcoil.getUsageStatistics());
  const beforeCoil = await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil' }));
  write(join(pathFor('pi'), 'late-external.jsonl'), piMessage('late-external-request', 'late-external', 'pi', 0, { input: 7, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 11 }));
  write(join(pathFor('coil'), 'late-coil.jsonl'), piMessage('late-coil-request', 'late-coil', 'coil', 0, { input: 8, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 13 }));
  await page.getByRole('button', { name: '用量统计', exact: true }).click();
  await dashboard.waitFor();
  await page.clock.fastForward(65_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await dashboard.getByRole('button', { name: 'Coil 产生的用量', exact: true }).click();
  await dashboard.getByRole('button', { name: '今天', exact: true }).click();
  const unchangedMachine = await page.evaluate(() => window.coilcoil.getUsageStatistics());
  const unchangedCoil = await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil' }));
  assert.equal(unchangedMachine.summary.totalTokens, beforeMachine.summary.totalTokens);
  assert.equal(unchangedCoil.summary.totalTokens, beforeCoil.summary.totalTokens);
  assert.equal(unchangedMachine.generatedAt, beforeMachine.generatedAt);
  check('新日志写入后，重开页面、等待、页面恢复可见及切换范围/筛选都不会更新两个范围的统计', true);
  await dashboard.getByRole('button', { name: '刷新', exact: true }).click();
  await until(async () => {
    const current = await page.evaluate(() => window.coilcoil.getUsageStatistics());
    return !current.refreshing && current.summary.totalTokens === beforeMachine.summary.totalTokens + 24;
  }, 'Manual refresh did not incorporate newly added requests');
  const updatedCoil = await page.evaluate(() => window.coilcoil.getUsageStatistics({ scope: 'coil' }));
  assert.equal(updatedCoil.summary.totalTokens, beforeCoil.summary.totalTokens + 13);
  check('仅在再次点击刷新后，本机和Coil快照才纳入新请求', true);
}
