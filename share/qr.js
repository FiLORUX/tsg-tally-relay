// The join link as a QR code in a terminal. The encoder is Project Nayuki's
// QR Code generator, version 1.5.0, vendored byte for byte (vendor/, MIT, its
// licence in its header): Node has no generator, and one written here would
// have only that library to be tested against. It is a script, not a module,
// so it is run in a fresh vm context to read its one global. That is a way to
// load the file unchanged, not isolation: Node's vm is no security boundary.
// The pinned SHA-256 below, checked at load and by the tests, is the control.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

export const QRCODEGEN_SHA256 = '99a61998d4cedf7b1d927ac8ae2f41e0c64a5c89d7de0a76bffd3cb4dda40e89';
/** Modules of light margin on each side, as the standard asks. */
export const QUIET_ZONE = 4;

const source = readFileSync(new URL('./vendor/qrcodegen.js', import.meta.url));
if (createHash('sha256').update(source).digest('hex') !== QRCODEGEN_SHA256) {
  throw new Error('share/vendor/qrcodegen.js differs from QR Code generator 1.5.0');
}
const context = vm.createContext({});
vm.runInContext(source.toString('utf8'), context, { filename: 'qrcodegen.js' });
const { QrCode } = context.qrcodegen;

const DARK = '16';
const LIGHT = '231';

/** The symbol for `text` at error correction level `level` ('M' or 'L'): `size` and `dark(x, y)`. */
export function encode(text, level) {
  const qr = QrCode.encodeText(text, level === 'L' ? QrCode.Ecc.LOW : QrCode.Ecc.MEDIUM);
  return { size: qr.size, version: qr.version, dark: (x, y) => x >= 0 && y >= 0 && x < qr.size && y < qr.size && qr.getModule(x, y) };
}

/** Rows and columns a symbol of `size` modules takes, two modules to a row, with its quiet zone. */
export function footprint(size) {
  const side = size + 2 * QUIET_ZONE;
  return { columns: side, rows: Math.ceil(side / 2) };
}

/**
 * The code drawn for a terminal of `columns` by `rows`, leaving one row for
 * the status line: level M, the app's, where it fits, else L; null when
 * neither fits. Each line is black on white (SGR 38;5;16 and 48;5;231): a
 * cell of two equal modules is a space in their colour, a mixed cell is
 * U+2580 with the upper module as foreground. The colours are the image, so
 * they are drawn under NO_COLOR too.
 */
export function draw(text, { columns, rows, reserve = 1 }) {
  for (const level of ['M', 'L']) {
    const symbol = encode(text, level);
    const fit = footprint(symbol.size);
    if (fit.columns <= columns && fit.rows + reserve <= rows) return { level, version: symbol.version, lines: lines(symbol) };
  }
  return null;
}

/** The smallest terminal `draw` accepts for `text` with `reserve` rows kept free: `{columns, rows}`. */
export function needed(text, reserve = 1) {
  const fit = footprint(encode(text, 'L').size);
  return { columns: fit.columns, rows: fit.rows + reserve };
}

function lines({ size, dark }) {
  const side = size + 2 * QUIET_ZONE;
  const out = [];
  for (let y = 0; y < side; y += 2) {
    let line = '';
    let style = '';
    for (let x = 0; x < side; x += 1) {
      const top = dark(x - QUIET_ZONE, y - QUIET_ZONE) ? DARK : LIGHT;
      // An odd side leaves the last row's lower half outside the code.
      const bottom = y + 1 < side ? (dark(x - QUIET_ZONE, y + 1 - QUIET_ZONE) ? DARK : LIGHT) : null;
      let next;
      let glyph;
      if (bottom === top) {
        next = `\x1b[48;5;${top}m`;
        glyph = ' ';
      } else {
        next = bottom === null ? `\x1b[38;5;${top};49m` : `\x1b[38;5;${top};48;5;${bottom}m`;
        glyph = '▀';
      }
      if (next !== style) line += next;
      style = next;
      line += glyph;
    }
    out.push(`${line}\x1b[0m`);
  }
  return out;
}

/** Reads drawn lines back into modules: what a camera would see. For the tests. */
export function modulesOf(drawn) {
  const rows = [];
  for (const line of drawn) {
    const top = [];
    const bottom = [];
    let fg = null;
    let bg = null;
    for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
      const sgr = /^\x1b\[([0-9;]*)m$/.exec(part);
      if (sgr) {
        const codes = sgr[1].split(';');
        for (let i = 0; i < codes.length; i += 1) {
          if (codes[i] === '38' && codes[i + 1] === '5') fg = codes[(i += 2)];
          else if (codes[i] === '48' && codes[i + 1] === '5') bg = codes[(i += 2)];
          else if (codes[i] === '49') bg = null;
          else if (codes[i] === '0') fg = bg = null;
        }
        continue;
      }
      for (const glyph of part) {
        top.push(glyph === ' ' ? bg === DARK : fg === DARK);
        bottom.push(glyph === ' ' ? bg === DARK : bg === null ? null : bg === DARK);
      }
    }
    rows.push(top);
    if (bottom.some((m) => m !== null)) rows.push(bottom);
  }
  return rows;
}
