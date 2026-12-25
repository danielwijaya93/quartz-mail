import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { loadServerConfig, type ServerConfig } from './config.js';
import { csrfMiddleware, tailnetIdentityMiddleware } from './auth.js';
import { createJmapProxyRoutes } from './jmap-proxy.js';

export interface EmbeddedAsset {
  contentType: string;
  base64: string;
}

export type EmbeddedAssetMap = Record<string, EmbeddedAsset>;

const MIME_BY_EXT: Record<string, string> = {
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

export function createApp(config: ServerConfig, embeddedAssets?: EmbeddedAssetMap): Hono {
  const root = new Hono();
  const basePath = config.basePath; // '' or '/mail'

  const subApp = new Hono();
  // Defense-in-depth response headers for the SPA/API. The attachment
  // download route sets its own stricter CSP/nosniff and is exempted.
  subApp.use('*', async (c, next) => {
    await next();
    if (c.req.path.includes('/jmap/download/')) return;
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
        "object-src 'none'; base-uri 'self'; frame-src 'self'; frame-ancestors 'none'; form-action 'self'",
    );
  });
  subApp.use('/api/*', tailnetIdentityMiddleware(config));
  subApp.use('/api/*', csrfMiddleware('/api/jmap/api'));
  subApp.route('/api', createJmapProxyRoutes(config));

  subApp.get('/healthz', (c) => c.json({ ok: true }));

  // Serve SPA static assets (embedded in standalone binary, or from dist/client on disk)
  subApp.get('*', (c) => {
    const reqPath = c.req.path;
    const relPath = basePath && reqPath.startsWith(basePath) ? reqPath.slice(basePath.length) : reqPath;
    const cleanRel = relPath.replace(/^\/+/, '');

    if (embeddedAssets) {
      const asset = cleanRel ? embeddedAssets[cleanRel] : undefined;
      if (asset) {
        const isHashed = cleanRel.startsWith('assets/');
        return new Response(Buffer.from(asset.base64, 'base64'), {
          status: 200,
          headers: {
            'Content-Type': asset.contentType,
            'Cache-Control': isHashed ? 'public, max-age=31536000, immutable' : 'no-cache',
          },
        });
      }
      const indexAsset = embeddedAssets['index.html'];
      if (indexAsset) {
        return new Response(Buffer.from(indexAsset.base64, 'base64'), {
          status: 200,
          headers: {
            'Content-Type': indexAsset.contentType,
            'Cache-Control': 'no-cache',
          },
        });
      }
    }

    if (cleanRel) {
      const rootDir = resolve(config.clientDistDir);
      const candidate = resolve(rootDir, cleanRel);
      const withinRoot = candidate === rootDir || candidate.startsWith(rootDir + '/');
      if (withinRoot && existsSync(candidate) && statSync(candidate).isFile()) {
        const ext = extname(candidate).toLowerCase();
        const isHashedAsset = cleanRel.startsWith('assets/');
        return new Response(readFileSync(candidate), {
          status: 200,
          headers: {
            'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
            'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
          },
        });
      }
    }

    const indexPath = join(config.clientDistDir, 'index.html');
    if (existsSync(indexPath)) {
      return new Response(readFileSync(indexPath, 'utf8'), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      });
    }

    return c.text('Quartz Mail frontend not built yet. Run `npm run build` or `npm run dev`.', 503);
  });

  if (basePath) {
    // Redirect /mail -> /mail/ so relative asset URLs resolve predictably
    root.get(basePath, (c) => c.redirect(`${basePath}/`, 301));
    root.route(basePath, subApp);
  } else {
    root.route('/', subApp);
  }

  return root;
}

export function startServer(embeddedAssets?: EmbeddedAssetMap): void {
  const config = loadServerConfig();
  if (config.allowedTailnetUsers.length === 0) {
    console.warn(
      'WARNING: no --allowed-tailnet-users / QUARTZ_MAIL_ALLOWED_TAILNET_USERS configured: tailnet-auto mode lets ANY device/user on the tailnet read and send as ' +
        `${config.jmapUsername}. Restrict Tailscale Serve ACLs accordingly, or set allowed tailnet logins.`,
    );
  }
  const app = createApp(config, embeddedAssets);

  // Native Bun.serve when running as a compiled Bun binary
  const bunGlobal = (globalThis as { Bun?: { serve: (opts: Record<string, unknown>) => unknown } }).Bun;
  if (bunGlobal) {
    bunGlobal.serve({
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
      // Keep SSE streams alive indefinitely
      idleTimeout: 0,
    });
    console.log(`quartz-mail listening on http://${config.host}:${config.port}${config.basePath || '/'}`);
    return;
  }

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      console.log(`quartz-mail listening on http://${info.address}:${info.port}${config.basePath || '/'}`);
    },
  );
  // Critical for Node 22/24: prevent 5-minute default requestTimeout from killing SSE streams
  if ('requestTimeout' in server) {
    (server as { requestTimeout: number }).requestTimeout = 0;
  }
}

const isMain =
  (process.argv[1] && resolve(process.argv[1]).endsWith('index.ts')) ||
  (process.argv[1] && resolve(process.argv[1]).endsWith('index.js'));

if (isMain && !process.env.VITEST) {
  startServer();
}
