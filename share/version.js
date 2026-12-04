// Which sharer this is: the version, and the commit when it runs from a git
// checkout, for the first log line and --version. Read from the checkout's
// own files, so no git is needed and nothing is run.

import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.0.0';

/** The commit of the checkout this file sits in, 12 hex digits, or null. */
export function commit(start = fileURLToPath(new URL('..', import.meta.url))) {
  let dir = start;
  for (let level = 0; level < 3; level += 1) {
    const dotGit = join(dir, '.git');
    try {
      let gitDir = dotGit;
      if (statSync(dotGit).isFile()) {
        const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'));
        if (!pointer) return null;
        gitDir = resolve(dir, pointer[1].trim());
      }
      const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
      if (/^[0-9a-f]{40}$/.test(head)) return head.slice(0, 12);
      const ref = /^ref: (refs\/[^\s]+)$/.exec(head)?.[1];
      if (!ref) return null;
      try {
        return readFileSync(join(gitDir, ref), 'utf8').trim().slice(0, 12);
      } catch {
        const packed = readFileSync(join(gitDir, 'packed-refs'), 'utf8').split('\n').find((l) => l.endsWith(` ${ref}`));
        return packed && /^[0-9a-f]{40} /.test(packed) ? packed.slice(0, 12) : null;
      }
    } catch {
      const up = dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
  }
  return null;
}
