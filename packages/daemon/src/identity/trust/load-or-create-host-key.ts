import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostKeySchema } from '@impz/api';
import type { HostKey } from '@impz/api';

// Reads this host's Ed25519 signing key from the data dir, or makes it on the first start, and
// returns its public key as a document whose `kid` is the host's issuer. The broker's key is
// another key and stays the broker's.
export function loadOrCreateHostKey(dataDir: string, hostId: string): HostKey {
  const directory = join(dataDir, 'identity');
  const path = join(directory, 'host-key.pem');

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);

  if (!existsSync(path)) {
    const pair = generateKeyPairSync('ed25519');

    writeFileSync(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
      flag: 'wx',
    });
  }

  const privateKey = readPrivateKey(path);

  return HostKeySchema.parse({
    ...createPublicKey(privateKey).export({ format: 'jwk' }),
    alg: 'EdDSA',
    use: 'sig',
    kid: `host:${hostId}`,
  });
}

function readPrivateKey(path: string) {
  try {
    const key = createPrivateKey(readFileSync(path, 'utf8'));

    if (key.asymmetricKeyType === 'ed25519') {
      return key;
    }
  } catch {
    // the message below names the file
  }

  throw new Error(`${path} is not an Ed25519 private key in PKCS8 PEM; fix or remove the file`);
}
