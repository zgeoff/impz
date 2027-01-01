import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';

export interface HostIdentity {
  readonly hostID: string;
  readonly issuer: string;
}

interface FileMode {
  readonly mode: number;
}

interface DurableWrites {
  readonly writeFileDurably: (path: string, data: string, options: FileMode) => void;
  readonly writeToDisk: (paths: readonly string[]) => void;
}

export function readValue(dataDir: string, writes: DurableWrites): HostIdentity {
  const path = join(dataDir, 'tailnet-names', 'host-id');
  const hostID = readHostID(path, writes);

  if (!/^[0-9a-f]{32}$/v.test(hostID)) {
    throw new Error(`${path} must contain a host ID with 32 lowercase hexadecimal digits`);
  }

  return { hostID, issuer: `host:${hostID}` };
}

function readHostID(path: string, writes: DurableWrites): string {
  try {
    if (!existsSync(path)) {
      writeHostID(path, writes);
    }

    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    throw new Error(`could not load host ID at ${path}: ${getErrorMessage(error)}`, {
      cause: error,
    });
  }
}

function writeHostID(path: string, writes: DurableWrites): void {
  const directory = dirname(path);
  const pending = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const id = randomBytes(16).toString('hex');

  mkdirSync(directory, { recursive: true });

  try {
    writes.writeFileDurably(pending, `${id}\n`, { mode: 0o600 });

    try {
      linkSync(pending, path);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error;
      }
    }

    writes.writeToDisk([directory]);
  } finally {
    rmSync(pending, { force: true });
  }
}
