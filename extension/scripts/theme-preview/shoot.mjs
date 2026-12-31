// Screenshot each theme after its scene has animated for a few seconds (real-time headless Chrome).
// node scripts/theme-preview/shoot.mjs <chrome.exe> <built index.html> <out dir> [themes...]
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [chrome, page, outDir, ...themes] = process.argv.slice(2);
const port = 9335;
const W = Number(process.env.SHOT_W ?? 400),
  H = Number(process.env.SHOT_H ?? 860),
  Q = process.env.SHOT_QUERY ?? '',
  DPR = Number(process.env.SHOT_DPR ?? 1);
const proc = spawn(
  chrome,
  [
    ...(process.env.CHROME_ARGS ?? '').split(' ').filter(Boolean),
    '--headless=new',
    `--remote-debugging-port=${port}`,
    '--allow-file-access-from-files',
    '--window-size=400,860',
    `--user-data-dir=${process.env.TEMP}/theme-shoot`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let targets;
  for (let i = 0; i < 50 && !targets; i++) {
    await sleep(200);
    targets = await fetch(`http://127.0.0.1:${port}/json`)
      .then((r) => r.json())
      .catch(() => null);
  }
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    pending.get(m.id)?.(m);
  });
  const send = (method, params = {}) =>
    new Promise((r) => {
      pending.set(++id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DPR, mobile: false });
  for (const theme of themes.length ? themes : ['plain', 'lagoon', 'meadow', 'ember', 'night']) {
    await send('Page.navigate', { url: `${pathToFileURL(page).href}?theme=${theme}${Q}` });
    await sleep(Number(process.env.WAIT_MS ?? 3000));
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(`${outDir}/${theme}.png`, Buffer.from(shot.result.data, 'base64'));
    const errs = await send('Runtime.evaluate', {
      expression: 'document.querySelector("canvas") ? "canvas ok" : "no canvas"',
      returnByValue: true,
    });
    console.log(theme, errs.result.result.value);
  }
  ws.close();
} finally {
  proc.kill();
}
