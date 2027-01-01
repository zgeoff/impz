import type { Database } from 'bun:sqlite';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { CapturedHost } from './types';

// Reads a host's records and files at one moment, as a kill of its impd would leave them. Each call
// is synchronous, so the host writes nothing in between.
export function captureHost(dataDir: string, records: Database): CapturedHost {
  return { dataDir, records: records.serialize(), entries: readEntries(dataDir) };
}

// Sockets stay out, because they end with their impd.
function readEntries(dataDir: string): CapturedHost['entries'] {
  return readdirSync(dataDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);

      return {
        path: relative(dataDir, path),
        mode: statSync(path).mode,
        bytes: entry.isFile() ? readFileSync(path) : null,
      };
    })
    .toSorted((left, right) => left.path.length - right.path.length);
}
