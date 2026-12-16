import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readlink } from 'node:fs/promises';
import type { LocalEntry } from '@impz/local-tar';

// sha256 over each entry's path, type, mode, and the sha256 of its content or symlink target, in
// path order. Each entry hashes to a fixed-length line, so no two contexts share an encoding, and
// a move of the context to another folder with the same files changes nothing.
export async function readContextDigest(entries: readonly LocalEntry[]): Promise<string> {
  const hash = createHash('sha256');

  for (const entry of entries.toSorted((left, right) => (left.name < right.name ? -1 : 1))) {
    const content = await readEntryDigest(entry);

    hash.update(`${JSON.stringify([entry.name, entry.kind, entry.mode, content])}\n`);
  }

  return `sha256:${hash.digest('hex')}`;
}

async function readEntryDigest(entry: LocalEntry): Promise<string | null> {
  const hash = createHash('sha256');

  if (entry.kind === 'file') {
    for await (const chunk of createReadStream(entry.path)) {
      if (chunk instanceof Uint8Array) {
        hash.update(chunk);
      }
    }

    return hash.digest('hex');
  }

  if (entry.kind === 'symlink') {
    const target = await readlink(entry.path);

    return hash.update(target).digest('hex');
  }

  return null;
}
