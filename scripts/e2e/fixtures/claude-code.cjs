#!/usr/bin/env node
// A local protocol fixture: no credentials, network model calls, or real Claude CLI.
const { appendFileSync, mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
if (process.argv.includes('--version')) {
  process.stdout.write('2.1.314 (Claude Code)\n');
  process.exit(0);
}
if (process.env.CLAUDECODE) {
  process.stderr.write('Parent agent sentinel leaked into independent CLI\n');
  process.exit(86);
}
const arg = name => process.argv[process.argv.indexOf(name) + 1];
let id = arg(process.argv.includes('--resume') ? '--resume' : '--session-id');
const settings = JSON.parse(readFileSync(arg('--settings'), 'utf8'));
const project = join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9-]/g, '-'));
mkdirSync(project, { recursive: true });
const append = value => appendFileSync(join(project, `${id}.jsonl`), JSON.stringify({
  sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), ...value,
}) + '\n');
const launchLog = join(process.env.CLAUDE_CONFIG_DIR, 'launches.jsonl');
appendFileSync(launchLog, JSON.stringify({ id, pid: process.pid, args: process.argv.slice(2), cwd: process.cwd() }) + '\n');
const hookAuditLog = join(process.env.CLAUDE_CONFIG_DIR, 'hooks.jsonl');
let hooksSuppressed = false;
async function hook(name, extra = {}) {
  if (hooksSuppressed) return;
  appendFileSync(hookAuditLog, JSON.stringify({ name, id }) + '\n');
  for (const group of settings.hooks[name] ?? []) for (const item of group.hooks) {
    await new Promise((resolve, reject) => {
      const child = execFile(item.args ? item.command : '/bin/sh', item.args ?? ['-c', item.command], { env: process.env, timeout: 5_000 }, error => error ? reject(error) : resolve());
      child.stdin.end(JSON.stringify({ hook_event_name: name, session_id: id, ...extra }));
    });
  }
}
function currentTitle() {
  let customTitle, aiTitle;
  for (const line of readFileSync(join(project, `${id}.jsonl`), 'utf8').split('\n')) {
    if (!line) continue;
    const record = JSON.parse(line);
    if (record.type === 'custom-title' && typeof record.customTitle === 'string') customTitle = record.customTitle;
    if (record.type === 'ai-title' && typeof record.aiTitle === 'string') aiTitle = record.aiTitle;
  }
  return customTitle ?? aiTitle ?? 'Claude Code';
}
let queue = Promise.resolve();
async function command(value) {
  if (value === 'continue-without-hook') {
    const previousId = id, nextId = randomUUID(), preservedTitle = currentTitle();
    // Reproduce native continuation metadata without any lifecycle update.
    // The old registered transcript is the only discovery entry point.
    append({ type: 'continued-in', continuedInSessionId: nextId });
    id = nextId;
    hooksSuppressed = true;
    append({ type: 'custom-title', customTitle: preservedTitle });
    append({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: `LATEST_USER_AFTER_NO_HOOK_CONTINUATION ${id}` } });
    append({ type: 'assistant', uuid: randomUUID(), message: { id: randomUUID(), role: 'assistant', model: 'claude-fixture',
      content: `LATEST_ASSISTANT_AFTER_NO_HOOK_CONTINUATION ${id}`, stop_reason: 'end_turn',
      usage: { input_tokens: 25, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    process.stdout.write(`\r\nCONTINUED_WITHOUT_HOOK ${previousId} ${id}\r\nLATEST_CONTENT ${id}\r\n`);
    return;
  }
  await hook('UserPromptSubmit', { prompt: value });
  append({ type: 'user', message: { content: value } });
  if (value === 'fork') {
    id = randomUUID();
    append({ type: 'user', message: { content: 'Forked conversation' } });
    await hook('SessionStart', { source: 'fork' });
    process.stdout.write(`\r\nFORKED ${id}\r\n`);
  } else if (value === 'compact' || value === 'compact-new-id') {
    const previousId = id;
    const preservedTitle = currentTitle();
    // Official /compact normally keeps its UUID and appends a boundary/summary
    // to the existing transcript. The changed-ID command is a defensive fixture
    // only; it must not imply that real compact routinely creates a new UUID.
    if (value === 'compact-new-id') {
      id = randomUUID();
      append({ type: 'custom-title', customTitle: preservedTitle });
    }
    append({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 12_000 },
      content: `COMPACT_SUMMARY previous=${previousId} current=${id}` });
    append({ type: 'user', isMeta: true, isCompactSummary: true,
      message: { content: `Synthetic compact summary continuing ${previousId}` } });
    await hook('SessionStart', { source: 'compact', cwd: process.cwd(), transcript_path: join(project, `${id}.jsonl`) });
    process.stdout.write(`\r\n${value === 'compact' ? `COMPACTED ${id}` : `COMPACT_REKEYED ${previousId} ${id}`}\r\n`);
  } else if (value === 'work') {
    append({ type: 'ai-title', aiTitle: 'Official CLI title' });
    process.stdout.write('\r\nWORK_RUNNING\r\n');
    return;
  } else if (value === 'background') {
    await hook('Stop', { background_tasks: [{ id: 'task-one', status: 'running' }], session_crons: [] });
    await hook('Notification', { notification_type: 'idle_prompt' });
    process.stdout.write('\r\nBACKGROUND_ACTIVE\r\n');
    return;
  } else if (value === 'quit') {
    process.stdout.write('\r\nGOODBYE\r\n');
    process.exit(0);
  }
  const messageId = randomUUID();
  const assistant = output => ({ type: 'assistant', message: { id: messageId, model: 'claude-fixture', content: 'Fixture finished',
    stop_reason: output === 30 ? 'end_turn' : null,
    usage: { input_tokens: 100, output_tokens: output, cache_read_input_tokens: 800, cache_creation_input_tokens: 200 } } });
  append(assistant(1));
  append(assistant(30));
  if (value.includes('\n')) process.stdout.write(`\r\nMULTILINE_RECEIVED ${JSON.stringify(value)}\r\n`);
  await hook('Stop', { background_tasks: [], session_crons: [] });
  await hook('Notification', { notification_type: 'idle_prompt' });
  process.stdout.write('\r\nREADY_FOR_INPUT\r\n');
}
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
let input = '';
process.stdin.on('data', data => {
  // Opt-in test-only log: these fixtures receive synthetic inputs, never a real CLI.
  if (process.env.COIL_FIXTURE_INPUT_LOG) appendFileSync(process.env.COIL_FIXTURE_INPUT_LOG, data);
  for (const character of data) {
    if (character === '\u0000') continue;
    if (character === '\n') { input += '\n'; process.stdout.write('\r\nSOFT_NEWLINE\r\n'); }
    else if (character === '\r') {
      const value = input; input = '';
      if (value) queue = queue.then(() => command(value)).catch(error => { process.stderr.write(String(error)); process.exit(1); });
    } else if (character === '\u0003') { input = ''; }
    else input += character;
  }
});
append({ type: 'user', isMeta: true, message: { content: 'Fixture startup' } });
hook('SessionStart', { source: process.argv.includes('--resume') ? 'resume' : 'startup' }).then(() => {
  if (process.env.COIL_FIXTURE_BRACKETED_PASTE === '1') process.stdout.write('\x1b[?2004h');
  const marker = process.env.COILCOIL_CLIPBOARD_TEST_MARKER;
  process.stdout.write(`\r\n${marker ? `${marker}: ` : ''}CLAUDE_FIXTURE_READY ${id}\r\n`);
  if (process.argv.includes('--resume') && readFileSync(join(project, `${id}.jsonl`), 'utf8').includes(`LATEST_ASSISTANT_AFTER_NO_HOOK_CONTINUATION ${id}`)) {
    process.stdout.write(`RESTORED_LATEST_CONTENT ${id}\r\n`);
  }
}).catch(error => { process.stderr.write(String(error)); process.exit(1); });
