import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const POC_DIR = import.meta.dirname;
export const FIXTURES_DIR = path.join(POC_DIR, 'fixtures');
export const SEED_PATH = path.join(POC_DIR, 'seed.json');

export function loadSeedData() {
  return JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
}

export function loadFixturePages() {
  return {
    '/': fs.readFileSync(path.join(FIXTURES_DIR, 'demo-guide.html'), 'utf8'),
    '/rust-axum': fs.readFileSync(path.join(FIXTURES_DIR, 'rust-axum.html'), 'utf8'),
    '/espresso-guide': fs.readFileSync(path.join(FIXTURES_DIR, 'espresso-guide.html'), 'utf8'),
    '/passkeys-guide': fs.readFileSync(path.join(FIXTURES_DIR, 'passkeys-guide.html'), 'utf8')
  };
}

const EXPECTED_ROUTE_MARKERS = {
  '/': 'Bookmark Pilot — Brave Desktop POC Guide',
  '/rust-axum': '(3) axum: Rust web framework — GitHub',
  '/espresso-guide': 'Dialing In Modern Light-Roast Espresso Extraction',
  '/passkeys-guide': 'WebAuthn Passkeys Architecture'
};

function listenOnce(server, listenOpts) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenOpts, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Starts a strictly loopback-only dual-stack HTTP server serving the offline POC fixtures
 * on BOTH 127.0.0.1 and ::1 (when IPv6 loopback is available) on the exact same port,
 * rejecting any IPv4/IPv6 port collision and verifying every advertised URL & page body
 * against a unique per-instance nonce before returning.
 */
export async function startFixtureServer(preferredPort = 41731) {
  const pages = loadFixturePages();
  const nonce = crypto.randomBytes(16).toString('hex');

  const handler = (req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    const baseHeaders = {
      'Cache-Control': 'no-store',
      'X-Bookmark-Pilot-POC-Nonce': nonce
    };
    if (pathname === '/healthz') {
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, nonce, routes: Object.keys(pages) }));
      return;
    }
    const html = pages[pathname];
    if (html) {
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  };

  let ipv4Server = null;
  let ipv6Server = null;
  let port = 0;

  const maxAttempts = preferredPort === 0 ? 8 : 1;
  let lastBindErr = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const s4 = http.createServer(handler);
    try {
      await listenOnce(s4, { port: preferredPort, host: '127.0.0.1' });
    } catch (err) {
      lastBindErr = err;
      await closeServer(s4);
      continue;
    }

    const boundPort = s4.address().port;
    const s6 = http.createServer(handler);
    try {
      await listenOnce(s6, { port: boundPort, host: '::1', ipv6Only: true });
      ipv4Server = s4;
      ipv6Server = s6;
      port = boundPort;
      break;
    } catch (err) {
      await closeServer(s6);
      if (err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
        // Host genuinely lacks IPv6 loopback; IPv4-only is safe as long as localhost probes match our nonce
        ipv4Server = s4;
        ipv6Server = null;
        port = boundPort;
        break;
      }
      // Port collision on ::1 (e.g. EADDRINUSE): tear down IPv4 and refuse/retry so localhost cannot route elsewhere!
      await closeServer(s4);
      lastBindErr = new Error(
        `Port ${boundPort} is unavailable on IPv6 loopback (::1): ${err?.code || err?.message}. Choose an unoccupied --port.`
      );
    }
  }

  if (!ipv4Server) {
    throw lastBindErr || new Error(`Unable to bind loopback fixture server on port ${preferredPort}`);
  }

  const urls = {
    guide: `http://127.0.0.1:${port}/`,
    rust: `http://localhost:${port}/rust-axum`,
    rustHash: `http://localhost:${port}/rust-axum#middleware`,
    espresso: `http://127.0.0.1:${port}/espresso-guide`,
    passkeys: `http://127.0.0.1:${port}/passkeys-guide`
  };

  // Probe EVERY advertised URL (including localhost, 127.0.0.1, and ::1 when bound)
  // verifying HTTP 200, our unique instance nonce, and expected HTML marker text.
  const probes = [
    { url: `http://127.0.0.1:${port}/healthz`, marker: nonce },
    { url: urls.guide, marker: EXPECTED_ROUTE_MARKERS['/'] },
    { url: urls.rust, marker: EXPECTED_ROUTE_MARKERS['/rust-axum'] },
    { url: urls.espresso, marker: EXPECTED_ROUTE_MARKERS['/espresso-guide'] },
    { url: urls.passkeys, marker: EXPECTED_ROUTE_MARKERS['/passkeys-guide'] }
  ];
  if (ipv6Server) {
    probes.push({ url: `http://[::1]:${port}/rust-axum`, marker: EXPECTED_ROUTE_MARKERS['/rust-axum'] });
  }

  try {
    for (const probe of probes) {
      const resp = await fetch(probe.url);
      const gotNonce = resp.headers.get('x-bookmark-pilot-poc-nonce');
      const body = await resp.text();
      if (!resp.ok) {
        throw new Error(`Fixture probe failed for ${probe.url}: HTTP ${resp.status}`);
      }
      if (gotNonce !== nonce) {
        throw new Error(
          `Fixture probe for ${probe.url} reached a different HTTP service (nonce mismatch). Choose an unoccupied --port.`
        );
      }
      if (!body.includes(probe.marker)) {
        throw new Error(`Fixture probe for ${probe.url} did not return expected page content.`);
      }
    }
  } catch (err) {
    await Promise.all([closeServer(ipv4Server), closeServer(ipv6Server)]);
    throw err;
  }

  return {
    port,
    nonce,
    ipv6Bound: Boolean(ipv6Server),
    urls,
    async close() {
      await Promise.all([closeServer(ipv4Server), closeServer(ipv6Server)]);
    }
  };
}
