#!/usr/bin/env node
/**
 * Serve a local folder over the LAN so a phone can fetch a file directly.
 *
 * Why this exists: saving a >16 MB file into a picked (SAF) folder from the app
 * used to base64 the whole file in JS and OOM (App ≤0.3.30). When the only copy
 * of the fix is an APK the phone cannot save, this two-line server breaks the
 * deadlock — the browser downloads it to Downloads with no app involvement.
 *
 *   node tools/dev/serve-dist.mjs                 # dist/ on 0.0.0.0:8799
 *   node tools/dev/serve-dist.mjs --port 9000 --root .
 *
 * Read-only, GET/HEAD only, path-traversal guarded. Kill it when done.
 */
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf('--' + name);
  return index === -1 || args[index + 1] === undefined ? fallback : args[index + 1];
}

const port = Number(arg('port', '8799'));
const root = resolve(arg('root', 'dist'));

const TYPES = {
  '.apk': 'application/vnd.android.package-archive',
  '.tgz': 'application/gzip',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end();
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const name = normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, '');
  const file = resolve(join(root, name));
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('forbidden');
    return;
  }
  let stat;
  try {
    stat = statSync(file);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not a file');
    return;
  }
  res.writeHead(200, {
    'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': String(stat.size),
    'cache-control': 'no-store'
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
});

server.listen(port, '0.0.0.0', () => {
  console.log('serving ' + root);
  console.log('http://0.0.0.0:' + port + '/');
});
