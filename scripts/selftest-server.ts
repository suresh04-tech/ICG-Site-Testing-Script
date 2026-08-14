/**
 * Local self-test fixture.
 *
 * Starts two HTTP servers that stand in for Armor and AWS: identical content,
 * but the "aws" side has a deliberately slower server think-time and a slower
 * API endpoint. Use it to verify the tool end-to-end -- including the diagnosis
 * rules -- before pointing it at production.
 *
 *   node scripts/selftest-server.ts            # starts on 8081 / 8082
 *   npm run test:sites -- --config sites.selftest.json
 *
 * Ctrl-C to stop.
 */
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

interface Profile {
  port: number;
  label: string;
  /** Delay before the first response byte -- simulates application think-time. */
  serverWaitMs: number;
  /** Delay on the API endpoint -- simulates a slow backend/database call. */
  apiWaitMs: number;
  /** Delay on CSS/JS/images -- simulates slow static asset delivery. */
  assetWaitMs: number;
  /** Extra padding bytes in the HTML, to create a payload difference. */
  paddingBytes: number;
}

/**
 * 8081/8082 exercise the "slow backend" diagnosis: AWS is slower at every layer.
 * 8083/8084 exercise the "slow frontend" diagnosis: the HTML document responds
 * identically on both, but AWS delivers static assets slowly -- the case where
 * an HTTP-only test would find nothing and only the browser run reveals it.
 */
const PROFILES: Profile[] = [
  { port: 8081, label: 'armor-fixture', serverWaitMs: 30, apiWaitMs: 40, assetWaitMs: 0, paddingBytes: 0 },
  { port: 8082, label: 'aws-fixture', serverWaitMs: 350, apiWaitMs: 500, assetWaitMs: 0, paddingBytes: 40_000 },
  { port: 8083, label: 'armor-frontend-fixture', serverWaitMs: 30, apiWaitMs: 40, assetWaitMs: 5, paddingBytes: 0 },
  { port: 8084, label: 'aws-frontend-fixture', serverWaitMs: 32, apiWaitMs: 45, assetWaitMs: 400, paddingBytes: 0 },
];

const HTML = (profile: Profile): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${profile.label}</title>
<link rel="stylesheet" href="/assets/site.css">
<link rel="stylesheet" href="/assets/theme.css">
</head>
<body>
<h1>${profile.label}</h1>
<img src="/assets/logo.png" alt="logo" width="64" height="64">
<img src="/assets/hero.png" alt="hero" width="320" height="180">
<p id="data">loading...</p>
<!-- padding: ${'x'.repeat(profile.paddingBytes)} -->
<script src="/assets/app.js"></script>
</body>
</html>`;

// A 1x1 transparent PNG, enough for the browser to record an image resource.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function start(profile: Profile): http.Server {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://localhost:${profile.port}`);

    if (url.pathname === '/api/data') {
      await delay(profile.apiWaitMs);
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ label: profile.label, items: Array.from({ length: 20 }, (_, i) => i) }));
      return;
    }

    if (url.pathname === '/assets/app.js') {
      await delay(profile.assetWaitMs);
      response.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
      response.end(
        `fetch('/api/data').then(r=>r.json()).then(d=>{document.getElementById('data').textContent=d.label;});`,
      );
      return;
    }

    if (url.pathname.endsWith('.css')) {
      await delay(profile.assetWaitMs);
      response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' });
      response.end(`body{font-family:system-ui;margin:2rem}h1{color:#036}`);
      return;
    }

    if (url.pathname.endsWith('.png')) {
      await delay(profile.assetWaitMs);
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      response.end(PNG);
      return;
    }

    if (url.pathname === '/slow-fail') {
      // Never responds -- exercises the timeout path.
      return;
    }

    // /redirect/3 -> /redirect/2 -> /redirect/1 -> /  (exercises hop timing)
    const redirectMatch = /^\/redirect\/(\d+)$/.exec(url.pathname);
    if (redirectMatch) {
      const remaining = Number(redirectMatch[1]);
      await delay(profile.serverWaitMs);
      response.writeHead(302, { location: remaining <= 1 ? '/' : `/redirect/${remaining - 1}` });
      response.end();
      return;
    }

    // /status/404, /status/500 -- exercises the non-2xx handling.
    const statusMatch = /^\/status\/(\d{3})$/.exec(url.pathname);
    if (statusMatch) {
      await delay(profile.serverWaitMs);
      response.writeHead(Number(statusMatch[1]), { 'content-type': 'text/plain' });
      response.end(`status ${statusMatch[1]} from ${profile.label}`);
      return;
    }

    // Endless redirect loop -- exercises the MAX_REDIRECTS guard.
    if (url.pathname === '/redirect-loop') {
      response.writeHead(302, { location: '/redirect-loop' });
      response.end();
      return;
    }

    await delay(profile.serverWaitMs);
    const body = HTML(profile);
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    response.end(body);
  });

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      process.stderr.write(
        `Port ${profile.port} is already in use -- a previous fixture run is probably still going. ` +
          `Stop it, or change the port in scripts/selftest-server.ts.\n`,
      );
      process.exit(1);
    }
    throw error;
  });

  server.listen(profile.port, '127.0.0.1', () => {
    process.stdout.write(
      `${profile.label} listening on http://127.0.0.1:${profile.port} ` +
        `(server wait ${profile.serverWaitMs} ms, api ${profile.apiWaitMs} ms)\n`,
    );
  });
  return server;
}

const servers = PROFILES.map(start);

const shutdown = () => {
  for (const server of servers) server.close();
  process.stdout.write('fixture servers stopped\n');
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
