import { createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { HostKeySchema } from '@impz/api';
import type { HostKey } from '@impz/api';
import { exportJWK } from 'jose';
import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import type { TrustedIssuerRecord } from '../../platform/db/read-trusted-issuer';

export interface StubPeerHost {
  readonly issuer: string;
  readonly key: HostKey;

  // the host's signer, which trusts the hosts it was given, by issuer
  readonly signer: PeerSigner;
}

// A peer host with a key of its own, for a test of the signed calls that runs no impd. Its signer
// reads the issuers it trusts from the list given, at each call, so a test can change that list.
export async function createStubPeerHost(
  trusted: TrustedIssuerRecord[] = [],
  now: () => number = Date.now,
): Promise<StubPeerHost> {
  const pair = generateKeyPairSync('ed25519');
  const issuer = `host:${randomBytes(16).toString('hex')}`;

  const key = HostKeySchema.parse({
    ...(await exportJWK(createPublicKey(pair.privateKey))),
    alg: 'EdDSA',
    use: 'sig',
    kid: issuer,
  });

  return {
    issuer,
    key,
    signer: {
      issuer,
      sign: (bytes) => new Uint8Array(sign(null, bytes, pair.privateKey)),
      readIssuer: (wanted) =>
        Promise.resolve(trusted.find((record) => record.issuer === wanted) ?? null),
      now,
    },
  };
}

export function buildTrustedRecord(
  host: Readonly<Pick<StubPeerHost, 'issuer' | 'key'>>,
  name: string,
): TrustedIssuerRecord {
  return {
    issuer: host.issuer,
    kind: 'host',
    name,
    keys: [host.key],
    url: null,
    isGrantsKept: false,
    createdAt: new Date(0),
  };
}
