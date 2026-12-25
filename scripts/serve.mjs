// Local server: site/ as static files, /api/* through the same code that runs on Cloudflare.
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import worker from '../worker/index.js';

const ROOT = resolve(fileURLToPath(new URL('../site', import.meta.url)));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm', '.data': 'application/octet-stream', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.vtt': 'text/vtt; charset=utf-8',
};
const ENV_NAMES = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'MISTRAL_API_KEY', 'MODEL', 'ALLOWED_ORIGIN'];

async function api(req, res, env) {
  const request = new Request(new URL(req.url, `http://${req.headers.host || 'localhost'}`), {
    method: req.method,
    headers: Object.entries(req.headers).filter(([k, v]) => typeof v === 'string' && !['host', 'connection', 'cf-connecting-ip'].includes(k)),
    ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Readable.toWeb(req), duplex: 'half' }),
  });
  const out = await worker.fetch(request, env);
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
}

async function file(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }).end(); return; }
  const path = decodeURIComponent(req.url.split(/[?#]/)[0]);
  let full = resolve(ROOT, `.${path}`);
  if (path.includes('\0') || (full !== ROOT && !full.startsWith(ROOT + sep))) { res.writeHead(403).end('Forbidden'); return; }
  let info = await stat(full).catch(() => null);
  if (info?.isDirectory()) { full = join(full, 'index.html'); info = await stat(full).catch(() => null); }
  if (!info?.isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found'); return; }
  res.writeHead(200, {
    'content-type': TYPES[extname(full).toLowerCase()] || 'application/octet-stream',
    'content-length': info.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  await pipeline(createReadStream(full), res);
}

/** @param {{port?: number, host?: string, env?: object}} [opts] */
export function serve({ port = 4173, host = '127.0.0.1', env = {} } = {}) {
  const server = createServer((req, res) => {
    const work = req.url.startsWith('/api/') ? api(req, res, env) : file(req, res);
    work.catch((err) => {
      if (err?.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
      if (!res.headersSent) res.writeHead(err instanceof URIError ? 400 : 500);
      res.end();
    });
  });
  return new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, () => ok(server)); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = Object.fromEntries(ENV_NAMES.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const port = Number(process.env.PORT) || 4173;
  const host = process.env.HOST || '127.0.0.1';
  await serve({ port, host, env });
  const health = await (await worker.fetch(new Request('http://localhost/api/health'), env)).json();
  console.log(`Underpin is on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  console.log(health.live ? `Live model: ${health.provider}, ${health.model}` : 'No model key found: the rule-based agents (no LLM) will run.');
}
