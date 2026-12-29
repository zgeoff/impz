import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { writeFileDurably, writeToDisk } from '../../platform/process/write-file-durably';

export interface HostIdentity {
  readonly hostID: string;
  readonly issuer: string;
}

export function readValue(dataDir: string): HostIdentity {
  const path = join(dataDir, 'tailnet-names', 'host-id');
  const hostID = readHostID(path);

  if (!/^[0-9a-f]{32}$/v.test(hostID)) {
    throw new Error(`${path} must contain a host ID with 32 lowercase hexadecimal digits`);
  }

  return { hostID, issuer: `host:${hostID}` };
}

function readHostID(path: string): string {
  try {
    if (!existsSync(path)) {
      writeHostID(path);
    }

    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    throw new Error(`could not load host ID at ${path}: ${getErrorMessage(error)}`, {
      cause: error,
    });
  }
}

function writeHostID(path: string): void {
  const directory = dirname(path);
  const pending = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const id = randomBytes(16).toString('hex');

  mkdirSync(directory, { recursive: true });

  try {
    writeFileDurably(pending, `${id}\n`, { mode: 0o600 });

    try {
      linkSync(pending, path);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error;
      }
    }

    writeToDisk([directory]);
  } finally {
    rmSync(pending, { force: true });
  }
}
