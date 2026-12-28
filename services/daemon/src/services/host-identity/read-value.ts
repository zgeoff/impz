import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface HostIdentity {
  readonly hostID: string;
  readonly issuer: string;
}

export function readValue(dataDir: string): HostIdentity {
  const hostID = readHostID(dataDir);

  return { hostID, issuer: `host:${hostID}` };
}

function readHostID(dataDir: string): string {
  const directory = join(dataDir, 'tailnet-names');
  const path = join(directory, 'host-id');

  if (existsSync(path)) {
    return readFileSync(path, 'utf8').trim();
  }

  mkdirSync(directory, { recursive: true });

  const id = randomBytes(16).toString('hex');

  writeFileSync(path, `${id}\n`, { mode: 0o600, flag: 'wx' });

  return id;
}
