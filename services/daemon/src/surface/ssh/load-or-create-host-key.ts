import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { utils } from 'ssh2';
import { formatKeyFingerprint } from '../../platform/ssh/authorized-keys';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';

export { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';

export function setupSshDir(dataDir: string): string {
  const directory = join(dataDir, 'ssh');

  mkdirSync(directory, { recursive: true, mode: 0o700 });

  return directory;
}

export function loadOrCreateHostKey(sshDir: string): string {
  const path = join(sshDir, 'host_key');

  if (existsSync(path)) {
    return readFileSync(path, 'utf8');
  }

  const pair = generateEd25519Key();

  writeFileSync(path, pair.private, { mode: 0o600, flag: 'wx' });

  return pair.private;
}

export function readFingerprint(privateKey: string): string {
  const parsed = utils.parseKey(privateKey);

  if (parsed instanceof Error) {
    throw parsed;
  }

  return formatKeyFingerprint(parsed.getPublicSSH());
}
