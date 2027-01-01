import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { openHostDatabase } from '../../impd/open-host-database';
import type { CapturedHost } from './types';

// what mkdtemp adds to the name it is given
const RANDOM_LENGTH = 6;

// The options that start a test impd on a copy of a captured host. A record of a guest's memory
// names the data folder, so each copy gets a folder whose path is as long, and takes the old path
// out byte for byte: SQLite keeps text as it is written.
export function createHostCopy(
  stack: Readonly<AsyncDisposableStack>,
  captured: CapturedHost,
): Pick<TestImpdOptions, 'dataDir' | 'openDatabase'> {
  const dataDir = mkdtempSync(captured.dataDir.slice(0, -RANDOM_LENGTH));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  invariant(dataDir.length === captured.dataDir.length, 'a copy has a path of the same length');

  for (const entry of captured.entries) {
    const path = join(dataDir, entry.path);

    if (entry.bytes === null) {
      mkdirSync(path, { mode: entry.mode });
    } else {
      writeFileSync(path, replacePath(entry.bytes, captured.dataDir, dataDir), {
        mode: entry.mode,
      });
    }
  }

  return {
    dataDir,
    openDatabase: (now) => {
      const records = replacePath(captured.records, captured.dataDir, dataDir);

      return openHostDatabase(Database.deserialize(records), now);
    },
  };
}

function replacePath(bytes: Buffer, from: string, to: string): Buffer {
  const copy = Buffer.from(bytes);

  for (let at = copy.indexOf(from); at !== -1; at = copy.indexOf(from, at + to.length)) {
    copy.write(to, at);
  }

  return copy;
}
