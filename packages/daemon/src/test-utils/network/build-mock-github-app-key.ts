import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

interface MockGithubAppKey {
  readonly privateKeyPem: string;
  readonly publicKey: KeyObject;
}

export function buildMockGithubAppKey(): MockGithubAppKey {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });

  return {
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey,
  };
}
