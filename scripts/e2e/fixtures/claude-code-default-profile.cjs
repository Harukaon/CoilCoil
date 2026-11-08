#!/usr/bin/env node
// Local profile-selection fixture. It never reads credentials or calls a model.
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { execFile } = require('node:child_process');
const { homedir } = require('node:os');
const { join } = require('node:path');

if (process.argv.includes('--version')) {
  process.stdout.write('2.1.314 (Claude Code)\n');
  process.exit(0);
}

const arg = name => process.argv[process.argv.indexOf(name) + 1];
const id = arg(process.argv.includes('--resume') ? '--resume' : '--session-id');
const home = homedir();
const override = process.env.CLAUDE_CONFIG_DIR;
// Official CLI uses home for its global file when no config override is set,
// although the default transcript/settings directory is home/.claude.
const globalConfigPath = join(override || home, '.claude.json');
const config = JSON.parse(readFileSync(globalConfigPath, 'utf8'));
const metadata = {
  home,
  globalConfigPath,
  configOverridePresent: Object.hasOwn(process.env, 'CLAUDE_CONFIG_DIR'),
  configOverride: override ?? null,
  completedOnboarding: config.hasCompletedOnboarding === true,
  profileMarker: config.fixtureProfile,
};
writeFileSync(join(home, 'coil-default-profile-launch.json'), JSON.stringify(metadata));

const project = join(override || join(home, '.claude'), 'projects', process.cwd().replace(/[^a-zA-Z0-9-]/g, '-'));
mkdirSync(project, { recursive: true });
appendFileSync(join(project, `${id}.jsonl`), JSON.stringify({
  type: 'user', isMeta: true, sessionId: id, cwd: process.cwd(),
  timestamp: new Date().toISOString(), message: { content: 'Default profile fixture startup' },
}) + '\n');

const settings = JSON.parse(readFileSync(arg('--settings'), 'utf8'));
async function startHook() {
  for (const group of settings.hooks.SessionStart ?? []) for (const item of group.hooks) {
    await new Promise((resolve, reject) => {
      const child = execFile(item.args ? item.command : '/bin/sh', item.args ?? ['-c', item.command],
        { env: process.env, timeout: 5_000 }, error => error ? reject(error) : resolve());
      child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: id, source: 'startup' }));
    });
  }
}

process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
process.stdin.on('data', data => { if (data.includes('\u0003')) process.exit(0); });
startHook().then(() => {
  const result = metadata.completedOnboarding ? 'DEFAULT_PROFILE_REUSED' : 'FRESH_PROFILE\r\nWelcome\r\nSecurity notes';
  process.stdout.write(`\r\n${result}\r\nDEFAULT_PROFILE_FIXTURE_READY\r\n`);
}).catch(error => { process.stderr.write(String(error)); process.exit(1); });
