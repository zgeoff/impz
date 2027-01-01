import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { utils } from 'ssh2';
import { formatKeyFingerprint } from './authorized-keys';
import { createSshDir } from './create-ssh-dir';
import { generateEd25519Key } from './generate-ed25519-key';

interface HostKey {
  readonly privateKey: string;
  readonly fingerprint: string;
}

export function loadOrCreateHostKey(dataDir: string): HostKey {
  const privateKey = loadOrCreatePrivateKey(join(createSshDir(dataDir), 'host_key'));
  const parsed = utils.parseKey(privateKey);

  if (parsed instanceof Error) {
    throw parsed;
  }

  return { privateKey, fingerprint: formatKeyFingerprint(parsed.getPublicSSH()) };
}

function loadOrCreatePrivateKey(path: string): string {
  if (existsSync(path)) {
    return readFileSync(path, 'utf8');
  }

  const created = generateEd25519Key().private;

  writeFileSync(path, created, { mode: 0o600, flag: 'wx' });

  return created;
}
