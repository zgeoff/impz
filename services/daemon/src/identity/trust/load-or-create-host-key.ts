import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { HostKeySchema } from '@impz/api';
import type { HostKey } from '@impz/api';
import { exportJWK } from 'jose';

export interface HostSigner {
  readonly key: HostKey;
  readonly sign: (bytes: Uint8Array) => Uint8Array;
}

// Reads this host's Ed25519 signing key from the data dir, or makes it on the first start, and
// returns its public key as a document whose `kid` is the host's issuer, and a function that signs
// with it. Nothing else holds the private key. The broker's key is another key.
export async function loadOrCreateHostKey(dataDir: string, hostId: string): Promise<HostSigner> {
  const directory = join(dataDir, 'identity');
  const path = join(directory, 'host-key.pem');

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  writeKeyOnce(directory, path);

  // a key file that an older start or an operator left open to others is closed again
  chmodSync(path, 0o600);

  const privateKey = readPrivateKey(path);

  const key = HostKeySchema.parse({
    ...(await exportJWK(createPublicKey(privateKey))),
    alg: 'EdDSA',
    use: 'sig',
    kid: `host:${hostId}`,
  });

  return { key, sign: (bytes) => new Uint8Array(sign(null, bytes, privateKey)) };
}

// The key file appears whole or not at all: the key is written to a file of its own and then
// linked to the final name, which fails when that name exists. A start that dies half way leaves
// a stray file and no half key.
function writeKeyOnce(directory: string, path: string): void {
  if (existsSync(path)) {
    return;
  }

  const pending = join(directory, `host-key.pem.${randomBytes(8).toString('hex')}.tmp`);

  try {
    writeFileSync(
      pending,
      generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
      { mode: 0o600, flag: 'wx' },
    );

    linkSync(pending, path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error;
    }
  } finally {
    rmSync(pending, { force: true });
  }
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
