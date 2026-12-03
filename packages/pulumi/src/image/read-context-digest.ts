import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readlink } from 'node:fs/promises';
import type { LocalEntry } from '@impz/local-tar';

// sha256 over each entry's path, type, mode, and content or symlink target, in path order, so a
// move of the context to another folder with the same files changes nothing
export async function readContextDigest(entries: readonly LocalEntry[]): Promise<string> {
  const hash = createHash('sha256');

  for (const entry of entries.toSorted((left, right) => (left.name < right.name ? -1 : 1))) {
    hash.update(`${JSON.stringify([entry.name, entry.kind, entry.mode])}\n`);

    if (entry.kind === 'file') {
      for await (const chunk of createReadStream(entry.path)) {
        if (chunk instanceof Uint8Array) {
          hash.update(chunk);
        }
      }
    } else if (entry.kind === 'symlink') {
      const target = await readlink(entry.path);

      hash.update(target);
    }

    hash.update('\n');
  }

  return `sha256:${hash.digest('hex')}`;
}
