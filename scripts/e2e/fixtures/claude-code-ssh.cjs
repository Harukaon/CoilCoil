#!/usr/bin/env node
// Local OpenSSH stand-in: execute only the generated helper against an isolated
// fixture HOME. No sockets, SSH credentials or real remote hosts are used.
const { appendFileSync, existsSync, readFileSync, unlinkSync } = require('node:fs');
const { join } = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const fixture = process.argv[2];
const args = process.argv.slice(3);
const separator = args.indexOf('--');
const alias = args[separator + 1];
const command = args[separator + 2];
const config = JSON.parse(readFileSync(join(fixture, 'remote.json'), 'utf8'));
if (separator < 0 || !config.aliases.includes(alias) || typeof command !== 'string' || args.length !== separator + 3) {
  process.stderr.write('Unexpected fixture SSH invocation\n');
  process.exit(90);
}
const encoded = command.match(/'([A-Za-z0-9+/=]+)'$/)?.[1];
const request = encoded && JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
if (!request || request.target?.hostAlias !== alias || !['inspect', 'start', 'cleanup'].includes(request.mode)) {
  process.stderr.write('Unexpected fixture SSH request\n');
  process.exit(91);
}
appendFileSync(join(fixture, 'ssh-calls.jsonl'), JSON.stringify({
  alias, mode: request.mode, id: request.id, resume: request.resume,
  target: request.target, flags: args.slice(0, separator),
}) + '\n');
const rejectNextStart = join(fixture, 'reject-next-start');
if (request.mode === 'start' && existsSync(rejectNextStart)) {
  unlinkSync(rejectNextStart);
  process.stderr.write('Fixture SSH launch failed after a successful inspection\n');
  process.exit(93);
}
const env = { ...process.env, HOME: config.home, USERPROFILE: config.home, SHELL: '/bin/bash', PATH: config.path,
  ...(config.tmpDir ? { TMPDIR: config.tmpDir } : {}) };
delete env.BASH_ENV;
const child = spawn('/bin/sh', ['-c', command], { cwd: config.home, env, stdio: ['inherit', 'pipe', 'inherit'] });
let output = '';
child.stdout.on('data', chunk => {
  output += chunk.toString('utf8');
  let newline;
  while ((newline = output.indexOf('\n')) >= 0) {
    const line = output.slice(0, newline); output = output.slice(newline + 1);
    if (!line.startsWith('COIL_SSH_V1 ')) continue;
    const frame = JSON.parse(line.slice('COIL_SSH_V1 '.length));
    if (['exit', 'error', 'cleanup'].includes(frame.type)) {
      const token = request.runToken ?? request.runIdentity?.token;
      const statePath = token && join(config.home, '.cache', 'coilcoil', 'claude-ssh-runs', token, 'state.json');
      const manifest = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : undefined;
      const rootProcess = manifest?.identity?.root?.pid
        ? spawnSync('/bin/ps', ['-p', String(manifest.identity.root.pid), '-o', 'pid=,ppid=,stat=,lstart='], { encoding: 'utf8' }).stdout : undefined;
      appendFileSync(join(fixture, 'remote-events.jsonl'), JSON.stringify({
        alias, mode: request.mode, ...frame, manifest, rootProcess,
      }) + '\n');
    }
  }
});
child.stdout.pipe(process.stdout);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', error => { process.stderr.write(String(error)); process.exit(92); });
child.on('close', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
