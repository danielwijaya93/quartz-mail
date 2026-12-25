import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

const rootDir = resolve('.');
const clientDist = join(rootDir, 'dist', 'client');
const files = walk(clientDist);

const assets = {};
for (const file of files) {
  const rel = relative(clientDist, file).replace(/\\/g, '/');
  const ext = extname(file).toLowerCase();
  assets[rel] = {
    contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
    base64: readFileSync(file).toString('base64'),
  };
}

const entryPath = join(rootDir, 'dist', 'binary-entry.ts');
writeFileSync(
  entryPath,
  `import { startServer } from '../src/server/index.js';
const EMBEDDED_ASSETS = ${JSON.stringify(assets)};
startServer(EMBEDDED_ASSETS);
`,
  'utf8',
);

const outfile = process.env.OUTFILE || join(rootDir, 'dist', 'quartz-mail');
const bunBin = process.env.BUN_BIN || 'bun';
const args = ['build', '--compile', '--minify', entryPath, '--outfile', outfile];
if (process.env.BUN_TARGET) {
  args.push('--target', process.env.BUN_TARGET);
}

console.log(`Embedding ${files.length} frontend assets into ${outfile}...`);
execFileSync(bunBin, args, { stdio: 'inherit' });
console.log(`Built standalone binary: ${outfile}`);
