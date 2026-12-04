// The pages a person can meet: the association file that lets iOS open a
// join link in the app, and a plain page for a device without it. The page
// loads nothing from anywhere else. The code in the link's fragment is never
// sent to the server; the page's own script reads it only to build the
// button that opens the app.

/**
 * A browser that came by plain http is sent to https, where a zone leaves
 * that to the Worker. Only reads of a public host name are redirected: a
 * machine's own addresses and local names stay as they are, for development
 * and tests, and a WebSocket upgrade is never answered with a redirect.
 */
export function httpsRedirect(request) {
  const url = new URL(request.url);
  if (url.protocol !== 'http:' || (request.method !== 'GET' && request.method !== 'HEAD')) return null;
  if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') return null;
  const host = url.hostname;
  const local = !host.includes('.') || host.startsWith('[') || /^[0-9.]+$/.test(host) || /\.(local|localhost|test|internal)$/.test(host);
  if (local) return null;
  url.protocol = 'https:';
  return new Response(null, { status: 301, headers: { Location: url.toString(), 'Cache-Control': 'no-store' } });
}

const HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex',
  'Strict-Transport-Security': 'max-age=31536000',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
});

/** `APP_IDS` is a comma-separated list of "TEAMID.bundle.id". */
export function association(env) {
  const appIDs = String(env.APP_IDS ?? '').split(',').map((s) => s.trim()).filter((s) => /^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/.test(s));
  if (appIDs.length === 0) return new Response('No associated app.\n', { status: 404, headers: HEADERS });
  const body = { applinks: { details: [{ appIDs, components: [{ '/': '/j', comment: 'Join a shared tally' }] }] } };
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
  });
}

function escape(text) {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function link(url, text) {
  return /^https:\/\//.test(url ?? '') ? `<p><a href="${escape(url)}">${text}</a></p>` : '';
}

export function landing(env) {
  const html = `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>Thåst Tally · Join</title>
<style>
:root { --bg: #000; --text: #fff; --muted: #a1a1a8; --button: #fff; --ink: #000; }
@media (prefers-color-scheme: light) { :root { --bg: #f2f2f7; --text: #000; --muted: #5b5b61; --button: #000; --ink: #fff; } }
body { margin: 0; padding: 48px 20px; background: var(--bg); color: var(--text); font: 17px/1.45 -apple-system, system-ui, sans-serif; }
main { max-width: 26rem; margin: 0 auto; }
h1 { font-size: 31.7px; font-weight: 800; letter-spacing: -0.02em; margin: 0 0 12px; }
p { margin: 0 0 16px; }
.quiet { color: var(--muted); font-size: 13px; }
a { color: inherit; }
#open { display: block; text-align: center; padding: 15px; border-radius: 999px; background: var(--button); color: var(--ink); font-weight: 600; text-decoration: none; margin: 24px 0 16px; }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main>
<h1>Thåst Tally</h1>
<div id="with-code" hidden>
<p>Join code: shared tally.</p>
<a id="open" href="#">Open in Thåst Tally</a>
<p>Requires Thåst Tally. After installing, open the join link again.</p>
</div>
<div id="without-code">
<p>Join: scan the QR code with the Camera app.</p>
<p>Requires Thåst Tally. After installing, scan the code again.</p>
</div>
${link(env.APP_STORE_URL, 'Thåst Tally in the App Store')}
<p class="quiet">Code stays in this browser; not sent to the server. The code grants view access.</p>
<div class="quiet">${link(env.PRIVACY_URL, 'Privacy')}</div>
</main>
<script src="/join.js"></script>
</body>
</html>
`;
  return new Response(html, { headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
}

const SCRIPT = `// Builds the button that hands this page's code to the app.
const code = location.hash;
if (/^#1\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}$/.test(code)) {
  document.getElementById('open').href = 'thasttally://join/' + location.host + code;
  document.getElementById('with-code').hidden = false;
  document.getElementById('without-code').hidden = true;
}
`;

export function script() {
  return new Response(SCRIPT, { headers: { ...HEADERS, 'Content-Type': 'text/javascript; charset=utf-8' } });
}
