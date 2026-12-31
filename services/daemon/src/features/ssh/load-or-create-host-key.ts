import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { utils } from 'ssh2';
import type { HostKeys } from './types';

export function loadOrCreateHostKey(sshDir: string, generateKey: HostKeys['generateKey']): string {
  const path = join(sshDir, 'host_key');

  if (existsSync(path)) {
    return readFileSync(path, 'utf8');
  }

  const created = generateKey();

  writeFileSync(path, created, { mode: 0o600, flag: 'wx' });

  return created;
}

export function readFingerprint(
  privateKey: string,
  formatFingerprint: HostKeys['formatFingerprint'],
): string {
  const parsed = utils.parseKey(privateKey);

  if (parsed instanceof Error) {
    throw parsed;
  }

  return formatFingerprint(parsed.getPublicSSH());
}
