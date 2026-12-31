// Extract HTML files with the extension's real extractor (Defuddle bundle) in headless Chrome, plus a naive
// innerText read, for the red-team eval. Usage:
//   node scripts/extract-pages.mjs <chrome.exe> <pages dir> <out dir>
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [chrome, pagesDir, outDir] = process.argv.slice(2);
const extractJs = readFileSync(resolve('.output/chrome-mv3/extract.js'), 'utf8');
const port = 9334;
const proc = spawn(
  chrome,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    '--allow-file-access-from-files',
    `--user-data-dir=${process.env.TEMP}/extract-profile`,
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
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result?.result?.value;
  };
  await send('Page.enable');
  for (const dir of ['defuddle', 'innertext']) mkdirSync(join(outDir, dir), { recursive: true });
  for (const file of readdirSync(pagesDir)
    .filter((f) => f.endsWith('.html'))
    .sort()) {
    await send('Page.navigate', { url: pathToFileURL(resolve(pagesDir, file)).href });
    await sleep(400);
    await evaluate(extractJs);
    const ex = await evaluate('window.__askthepageExtract()');
    const inner = await evaluate('document.body.innerText');
    const name = file.replace(/\.html$/, '.md');
    writeFileSync(join(outDir, 'defuddle', name), ex.markdown, 'utf8');
    writeFileSync(join(outDir, 'innertext', name), inner, 'utf8');
    console.log(file, ex.method, ex.markdown.length, 'chars');
  }
  ws.close();
} finally {
  proc.kill();
}
