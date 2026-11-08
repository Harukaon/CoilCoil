import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const description = '原生Claude终端：真实ANSI颜色、尺寸、可配置配色与会话保留';
const fixture = mkdtempSync(join(tmpdir(), 'coil-claude-rendering-'));
const executable = join(fixture, 'claude');
const script = join(fixture, 'fixture.cjs');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
copyFileSync(new URL('../fixtures/claude-code-rendering.cjs', import.meta.url), script);
writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
chmodSync(executable, 0o700);
process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
export const launchOptions = {
  gpu: true,
  projects: ['projA'],
  env: { COILCOIL_CLAUDE_EXECUTABLE: executable, CLAUDE_CONFIG_DIR: fixture, NO_COLOR: '1', FORCE_COLOR: '0' },
};

export async function run({ app, page, paths, check, shot }) {
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15_000;
    while (!await predicate()) {
      assert.ok(Date.now() < deadline, label);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Claude Code', exact: true }).click();
  await page.getByRole('region', { name: 'Claude Code 会话', exact: true }).waitFor();
  const [session] = await page.evaluate(cwd => window.coilcoil.listClaudeCodeSessions(cwd), paths.projA);
  assert.ok(session);
  const snapshot = () => page.evaluate(id => window.coilcoil.getClaudeCodeTerminal(id), session.id);
  await until(async () => (await snapshot())?.output.includes('RENDER_SIZE'), 'PTY fixture never rendered');
  assert.match((await snapshot()).output, /\x1b\[38;2;215;119;87m/);
  check('父进程禁色设置不会污染原生PTY，CLI检测到truecolor并输出颜色序列', true);

  await page.locator('.claude-code-terminal .xterm-screen canvas').first().waitFor({ timeout: 15_000 });
  const pixels = async () => {
    const png = await page.locator('.claude-code-terminal .xterm-screen').screenshot({ scale: 'css' });
    return page.evaluate(async base64 => {
      const image = new Image(); image.src = `data:image/png;base64,${base64}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      const data = context.getImageData(0, 0, image.width, image.height).data;
      let orange = 0, yellow = 0, corner = 0;
      const orangeColumn = [], candidates = new Map();
      for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
        const i = (y * image.width + x) * 4, r = data[i], g = data[i + 1], b = data[i + 2];
        // CSS-scale GPU screenshots can round a channel by one 8-bit step.
        if (Math.abs(r - 215) <= 1 && Math.abs(g - 119) <= 1 && Math.abs(b - 87) <= 1) { orange++; if (x === 3) orangeColumn.push(y); }
        if (r > 100 && g > 70 && r > g * 1.12 && b < g * .7) yellow++;
        if (r > 180 && r < 240 && g > 80 && g < 160 && b > 50 && b < 120) { const key = `${r},${g},${b}`; candidates.set(key, (candidates.get(key) ?? 0) + 1); }
        if (x >= image.width - 10 && y >= image.height - 20 && r <= 1 && Math.abs(g - 200) <= 1 && Math.abs(b - 128) <= 1) corner++;
      }
      return { orange, yellow, orangeColumn, corner, candidates: [...candidates].sort((a, b) => b[1] - a[1]).slice(0, 4) };
    }, png.toString('base64'));
  };
  let rendered;
  await until(async () => { rendered = await pixels(); return rendered.orange > 100 && rendered.yellow > 10; }, 'ANSI colors did not reach the screen pixels')
    .catch(error => { throw new Error(`${error.message}: ${JSON.stringify(rendered)}`); });
  check('真实xterm画面包含RGB橙色与ANSI警告色像素', true);
  assert.ok(rendered.orangeColumn.length > 20);
  assert.equal(rendered.orangeColumn.length, rendered.orangeColumn.at(-1) - rendered.orangeColumn[0] + 1,
    'Adjacent full-block rows must have no background-colored seam');
  check('连续两行方块字符按终端格子绘制，截图像素中没有横向断缝', true);

  const window = await app.browserWindow(page);
  for (const [width, height] of [[1200, 800], [960, 720]]) {
    const before = await snapshot();
    await window.evaluate((win, size) => win.setSize(...size), [width, height]);
    await until(async () => (await snapshot()).sequence > before.sequence, 'PTY did not receive resized geometry');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const geometry = await page.locator('.claude-code-terminal').evaluate(host => {
      const bounds = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
      return {
        host: bounds(host), screen: bounds(host.querySelector('.xterm-screen')),
        canvas: bounds(host.querySelector('.xterm-screen canvas')),
      };
    });
    for (const part of ['screen', 'canvas']) {
      assert.ok(geometry[part].right <= geometry.host.right + 1, `${part} clipped at ${width}x${height}: ${JSON.stringify(geometry)}`);
      assert.ok(geometry[part].bottom <= geometry.host.bottom + 1, `${part} clipped at ${width}x${height}: ${JSON.stringify(geometry)}`);
    }
    assert.match((await snapshot()).output, /DEPTH 24/);
    await until(async () => (await pixels()).corner > 10, 'The final PTY cell is missing from the bottom-right screen pixels');
    check(`${width}×${height}窗口下PTY末行和最右字符完整可见，没有被内边距裁掉`, true);
    await shot(`native-render-${width}`);
  }

  const generation = (await snapshot()).generation;
  const chooseTheme = async (name, appearance) => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '外观', exact: true }).click();
    if (appearance) await page.getByRole('radiogroup', { name: '明暗', exact: true }).getByRole('radio', { name: new RegExp(`^${appearance}`) }).click();
    const group = page.getByRole('radiogroup', { name: '终端配色', exact: true });
    const choice = group.getByRole('radio', { name: new RegExp(`^${name}`) });
    await choice.click();
    assert.equal(await choice.getAttribute('aria-checked'), 'true');
    await page.getByRole('button', { name: '返回工作区', exact: true }).click();
    await page.locator('.claude-code-terminal .xterm-screen canvas').first().waitFor();
  };
  const backgroundPixel = async () => {
    const png = await page.locator('.claude-code-terminal .xterm-screen').screenshot({ scale: 'css' });
    return page.evaluate(async base64 => {
      const image = new Image(); image.src = `data:image/png;base64,${base64}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      return [...context.getImageData(Math.floor(image.width * .8), Math.floor(image.height * .5), 1, 1).data].slice(0, 3);
    }, png.toString('base64'));
  };
  const hasBackground = async expected => (await backgroundPixel()).every((value, index) => Math.abs(value - expected[index]) <= 1);
  for (const [name, expected] of [['浅色', [255, 255, 255]], ['暖纸', [245, 240, 230]], ['深色', [33, 33, 31]], ['深蓝', [29, 35, 51]]]) {
    await chooseTheme(name);
    await until(() => hasBackground(expected), `${name} palette did not reach the canvas`);
    assert.equal((await snapshot()).generation, generation, 'Theme selection restarted the CLI');
    assert.match((await snapshot()).output, /RENDER_SIZE/);
    check(`终端${name}配色实际渲染正确，原CLI进程与输出保留`, true);
  }
  for (const [mode, expected] of [['暗色', [33, 33, 31]], ['浅色', [255, 255, 255]]]) {
    await chooseTheme('跟随界面', mode);
    await until(() => hasBackground(expected), `Terminal did not follow ${mode} appearance`);
    assert.equal((await snapshot()).generation, generation);
  }
  check('跟随界面会随明暗设置切换，原CLI继续运行', true);
  await chooseTheme('暖纸');
  await page.reload();
  await page.getByRole('button', { name: '在 projA 中新建对话', exact: true }).waitFor();
  await page.locator('.project-tree').filter({ has: page.getByRole('button', { name: '在 projA 中新建对话', exact: true }) })
    .locator('.conversation-row').filter({ has: page.locator('.conversation-engine-icon') }).first().click();
  await page.locator('.claude-code-terminal .xterm-screen canvas').first().waitFor();
  await until(() => hasBackground([245, 240, 230]), 'Stored terminal theme did not survive renderer reload');
  assert.equal((await snapshot()).generation, generation);
  check('终端配色持久化，刷新后恢复同一CLI且保留已选配色', true);
  await shot('native-terminal-paper');
}
