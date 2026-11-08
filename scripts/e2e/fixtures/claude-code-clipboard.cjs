#!/usr/bin/env node
// Purely synthetic native terminal protocol fixture. No real Claude account.
const { appendFileSync, mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFile } = require('node:child_process');
if (process.argv.includes('--version')) { process.stdout.write('2.1.316 (Claude Code)\n'); process.exit(0); }
const valueOf = name => process.argv[process.argv.indexOf(name) + 1];
const id = valueOf(process.argv.includes('--resume') ? '--resume' : '--session-id');
const settings = JSON.parse(readFileSync(valueOf('--settings'), 'utf8'));
const marker = process.env.COILCOIL_CLIPBOARD_TEST_MARKER;
if (!marker || !marker.startsWith('coil-e2e-')) throw new Error('Synthetic clipboard marker missing');
const project = join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9-]/g, '-'));
mkdirSync(project, { recursive: true });
appendFileSync(join(project, `${id}.jsonl`), JSON.stringify({ type: 'user', isMeta: true, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), message: { content: 'Clipboard protocol fixture' } }) + '\n');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const payload = name => `${marker}: OSC ${name} 中文\nsecond line 😀`;
const sequence = (name, terminator) => `\x1b]52;c;${Buffer.from(payload(name)).toString('base64')}${terminator}`;
async function hook(name) {
  for (const group of settings.hooks[name] ?? []) for (const item of group.hooks) {
    await new Promise((resolve, reject) => {
      const child = execFile(item.args ? item.command : '/bin/sh', item.args ?? ['-c', item.command], { env: process.env, timeout: 5_000 }, error => error ? reject(error) : resolve());
      child.stdin.end(JSON.stringify({ hook_event_name: name, session_id: id, source: 'startup' }));
    });
  }
}
async function command(name) {
  if (name === 'bel') process.stdout.write(sequence('BEL', '\x07'));
  else if (name === 'st') process.stdout.write(sequence('ST', '\x1b\\'));
  else if (name === 'split') {
    const encoded = Buffer.from(payload('SPLIT')).toString('base64');
    for (const piece of ['\x1b]', '52;', 'c;', encoded.slice(0, 11), encoded.slice(11) + '\x1b', '\\']) { process.stdout.write(piece); await wait(25); }
  } else if (name === 'query') process.stdout.write('\x1b]52;c;?\x07');
  else if (name === 'select') process.stdout.write(`\x1b[2J\x1b[H${marker}: SELECTABLE_TERMINAL 中文 text\r\n${marker}: second selectable line\r\n`);
  process.stdout.write(`\r\n${marker}: DONE ${name}\r\n`);
}
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
let input = '', queue = Promise.resolve();
process.stdin.on('data', data => {
  appendFileSync(process.env.COILCOIL_CLIPBOARD_INPUT_LOG, JSON.stringify({ data: Buffer.from(data).toString('base64') }) + '\n');
  for (const character of data) {
    if (character === '\r') { const name = input; input = ''; queue = queue.then(() => command(name)).catch(error => { process.stderr.write(String(error)); process.exit(1); }); }
    else if (character !== '\u0000') input += character;
  }
});
hook('SessionStart').then(() => process.stdout.write(`\r\n${marker}: CLIPBOARD_FIXTURE_READY\r\n`)).catch(error => { process.stderr.write(String(error)); process.exit(1); });
