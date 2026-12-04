// The join link as a QR code on a terminal: the vendored encoder is the one
// pinned, and what is drawn is exactly its modules with a quiet zone.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { draw, encode, modulesOf, QRCODEGEN_SHA256, QUIET_ZONE } from '../share/qr.js';

const LINK = 'https://tally.thast.live/j#1.ICPzNJ6RG6NOSTQ1zqBQtw.oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8';

test('the vendored encoder is QR Code generator 1.5.0, byte for byte, with its licence', async () => {
  const bytes = await readFile(new URL('../share/vendor/qrcodegen.js', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), QRCODEGEN_SHA256);
  // The git blob id GitHub shows for javascript/qrcodegen.js at tag v1.5.0.
  const blob = createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
  assert.equal(blob, '043c2d0dafd32201890eb2f38aacdcd25527ae5d');
  assert.match(bytes.toString('utf8', 0, 1200), /Copyright \(c\) Project Nayuki\. \(MIT License\)/);
});

test('level M, the app\'s, where 26 rows allow it; level L to fit 80 by 24; nothing smaller', () => {
  assert.equal(LINK.length, 95);
  const m = draw(LINK, { columns: 80, rows: 26 });
  assert.deepEqual([m.level, m.version, m.lines.length], ['M', 6, 25]);
  const l = draw(LINK, { columns: 80, rows: 24 });
  assert.deepEqual([l.level, l.version, l.lines.length], ['L', 5, 23]);
  assert.equal(draw(LINK, { columns: 80, rows: 23 }), null);
  assert.equal(draw(LINK, { columns: 44, rows: 40 }), null);
});

test('what is drawn reads back as the encoder\'s modules inside a light quiet zone of four', () => {
  for (const [level, rows] of [['M', 26], ['L', 24]]) {
    const symbol = encode(LINK, level);
    const drawn = modulesOf(draw(LINK, { columns: 80, rows }).lines);
    const side = symbol.size + 2 * QUIET_ZONE;
    assert.equal(drawn.length, side, level);
    for (let y = 0; y < side; y += 1) {
      assert.equal(drawn[y].length, side, `${level} row ${y}`);
      for (let x = 0; x < side; x += 1) {
        assert.equal(drawn[y][x], symbol.dark(x - QUIET_ZONE, y - QUIET_ZONE), `${level} module ${x},${y}`);
      }
    }
  }
});

test('the code uses black and white only, and every line resets its colours', () => {
  for (const text of draw(LINK, { columns: 80, rows: 26 }).lines) {
    for (const [, codes] of text.matchAll(/\x1b\[([0-9;]*)m/g)) assert.match(codes, /^(38;5;(16|231)(;48;5;(16|231)|;49)?|48;5;(16|231)|0)$/);
    assert.ok(text.endsWith('\x1b[0m'));
  }
});
