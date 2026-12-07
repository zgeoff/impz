import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { HostKey } from '../schemas/host-key-schema';

// A key document for a new Ed25519 key and a host ID of no host.
export function buildMockHostKey(overrides: Partial<HostKey> = {}): HostKey {
  const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });

  return {
    kty: 'OKP',
    crv: 'Ed25519',
    x: jwk.x ?? '',
    alg: 'EdDSA',
    use: 'sig',
    kid: `host:${randomBytes(16).toString('hex')}`,
    ...overrides,
  };
}
