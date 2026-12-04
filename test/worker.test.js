// The parts of the Worker that run without a Workers runtime. The room
// itself is tested in relay.integration.test.js.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TokenBucket, VIEWER_BUCKET } from '../worker/limits.js';
import { association, httpsRedirect, landing, script } from '../worker/pages.js';

test('the association file lists only well-formed app ids, for the join path', async () => {
  const response = association({ APP_IDS: 'ABCDE12345.se.thast.tally, nonsense' });
  assert.equal(response.headers.get('Content-Type'), 'application/json');
  assert.deepEqual((await response.json()).applinks.details[0].appIDs, ['ABCDE12345.se.thast.tally']);
  assert.equal(association({ APP_IDS: '' }).status, 404);
});

test('the landing page loads nothing from elsewhere and escapes its settings', async () => {
  const response = landing({ APP_STORE_URL: 'https://example.org/app?a=1&b="2"', PRIVACY_URL: 'javascript:alert(1)' });
  const html = await response.text();
  assert.match(response.headers.get('Content-Security-Policy'), /default-src 'none'; script-src 'self'/);
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
  assert.ok(html.includes('a=1&#38;b=&#34;2&#34;'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(!/src="https?:/.test(html));
  // A code that arrived in the link may have been tapped, not scanned.
  const withCode = html.slice(html.indexOf('id="with-code"'), html.indexOf('id="without-code"'));
  assert.ok(withCode.includes('Requires Thåst Tally. After installing, open the join link again.'));
  assert.ok(!/scan/i.test(withCode));
  assert.ok(html.slice(html.indexOf('id="without-code"')).includes('After installing, scan the code again.'));
  // The code leaves the browser by the button, so the page claims only
  // what holds: the server is never sent it.
  assert.ok(html.includes('Code not sent to the server. The code grants view access.'));
  assert.ok(!/stays in this browser/i.test(html));
});

test('the landing page links the App Store where the relay names it, and nothing where it does not', async () => {
  const store = 'https://apps.apple.com/app/id6841197468';
  const named = await landing({ APP_STORE_URL: store, PRIVACY_URL: 'https://tsg.thast.live/privacy/' }).text();
  assert.ok(named.includes(`href="${store}"`));
  assert.ok(named.includes('Thåst Tally in the App Store'));
  const bare = await landing({ APP_STORE_URL: '' }).text();
  assert.ok(!bare.includes('App Store'));
});

test('the page script builds the app link from the fragment and sends nothing', async () => {
  const text = await script().text();
  assert.ok(!/fetch|XMLHttpRequest|sendBeacon/.test(text));
  const element = () => ({ hidden: null, href: '' });
  const elements = { open: element(), 'with-code': element(), 'without-code': element() };
  const code = `#1.${'a'.repeat(22)}.${'b'.repeat(43)}`;
  new Function('location', 'document', text)({ hash: code, host: 'relay.example.org' }, { getElementById: (id) => elements[id] });
  assert.equal(elements.open.href, `thasttally://join/relay.example.org${code}`);
  assert.equal(elements['with-code'].hidden, false);
});

test('a viewer is held to a few challenges and then one every two seconds', () => {
  const bucket = new TokenBucket(VIEWER_BUCKET, 0);
  const passed = Array.from({ length: 10 }, () => bucket.take(0)).filter(Boolean).length;
  assert.equal(passed, VIEWER_BUCKET.capacity);
  assert.equal(bucket.take(1999), false);
  assert.equal(bucket.take(2000), true);
  assert.equal(bucket.dropped, 5);
});

test('a browser on plain http is sent to https; local development and WebSockets are not', () => {
  const ask = (url, init) => httpsRedirect(new Request(url, init));
  const sent = ask('http://relay.example.org/j?x=1');
  assert.equal(sent.status, 301);
  assert.equal(sent.headers.get('Location'), 'https://relay.example.org/j?x=1');
  assert.equal(ask('http://relay.example.org/', { method: 'HEAD' }).status, 301);
  assert.equal(ask('https://relay.example.org/j'), null);
  assert.equal(ask('http://relay.example.org/j', { method: 'POST' }), null);
  assert.equal(ask('http://relay.example.org/v1/rooms/a/watch', { headers: { Upgrade: 'websocket' } }), null);
  for (const host of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787', '192.168.1.20:8787', 'machine.local:8787', 'relay:8787']) {
    assert.equal(ask(`http://${host}/j`), null, host);
  }
});
