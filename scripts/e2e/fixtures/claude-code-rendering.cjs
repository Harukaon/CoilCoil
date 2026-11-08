#!/usr/bin/env node
// Exercise real PTY color detection, ANSI rendering and resize without a model.
if (process.argv.includes('--version')) {
  process.stdout.write('2.1.316 (Claude Code)\n');
  process.exit(0);
}

process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
function draw() {
  const color = process.stdout.getColorDepth() >= 24;
  const orange = color ? '\x1b[38;2;215;119;87m' : '';
  const yellow = color ? '\x1b[33m' : '';
  const cols = process.stdout.columns;
  const rows = process.stdout.rows;
  process.stdout.write('\x1b[2J\x1b[H\x1b[?25l'
    + `${orange}████ ORANGE_LOGO\x1b[0m\r\n`
    + `${orange}████ CONTINUOUS_BLOCKS\x1b[0m\r\n`
    + `${yellow}WARNING_COLOR\x1b[0m\r\n`
    + '\x1b[1mBOLD_LABEL\x1b[0m NORMAL_LABEL\r\n'
    + '中文宽度 | ASCII\r\n'
    + `RENDER_SIZE ${cols}x${rows} DEPTH ${process.stdout.getColorDepth()}\r\n`
    + `\x1b[${rows};1HLAST_ROW\x1b[${rows};${cols}H\x1b[48;2;0;200;128mX\x1b[0m`);
}
process.stdout.on('resize', draw);
let input = '';
process.stdin.on('data', data => {
  for (const character of data) {
    if (character === '\u0003') process.exit(0);
    if (character === '\r' || character === '\n') {
      if (input === 'render') draw();
      input = '';
    } else input += character;
  }
});
draw();
