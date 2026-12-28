// Serves e2e/site on http://127.0.0.1:8788 for the end-to-end test (started by playwright.config.ts).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./site/', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  // a GitLab-style repository for the code test (e2e/repo.spec.ts): its page and its archive
  const forge = url.pathname.match(/^\/acme\/demo\/-\/(tree|archive)\/([\w.-]+)/);
  if (forge) {
    if (forge[2] !== 'main' && forge[2] !== 'HEAD') return void res.writeHead(404).end('not found');
    const file = forge[1] === 'tree' ? 'acme/repo.html' : 'acme/demo-main.tar.gz';
    const type = forge[1] === 'tree' ? types['.html'] : 'application/gzip';
    return void res.writeHead(200, { 'content-type': type }).end(await readFile(join(root, file)));
  }
  const path = normalize(decodeURIComponent(url.pathname)).replace(/^([\\/]\.\.)+/, '');
  try {
    let body = await readFile(join(root, path));
    // ?run=<id>: a page of its own for each test (the fake backend lives for the whole run and opens a page it
    // has seen before at once, without the "Use this page?" card the tests go through)
    const run = url.searchParams.get('run');
    if (run && /^[\w-]{1,40}$/.test(run) && extname(path) === '.html') {
      body = Buffer.from(body.toString('utf8').replace('</main>', `  <p>Edition ${run}.</p>\n    </main>`));
    }
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(8788, '127.0.0.1');
