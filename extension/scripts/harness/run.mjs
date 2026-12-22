// Runs the harness in real Chrome (real time, not virtual) over the DevTools protocol and prints the result.
// node scripts/harness/run.mjs <chrome.exe> <file-url>
import { spawn } from 'node:child_process';
const [chrome, url] = process.argv.slice(2);
const port = 9333;
const proc = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, '--allow-file-access-from-files', '--window-size=420,760', `--user-data-dir=${process.env.TEMP}/harness-profile`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let targets;
  for (let i = 0; i < 50 && !targets; i++) { await sleep(200); targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null); }
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); });
  const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Page.navigate', { url });
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const r = await send('Runtime.evaluate', { expression: "document.getElementById('result')?.textContent || ''", returnByValue: true });
    if (r.result?.result?.value) {
      console.log(r.result.result.value);
      if (process.argv[4]) {
        const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 420, height: 700, scale: 1 } });
        (await import('node:fs')).writeFileSync(process.argv[4], Buffer.from(shot.result.data, 'base64'));
      }
      break;
    }
    if (i === 59) console.log('no result');
  }
  ws.close();
} finally { proc.kill(); }
