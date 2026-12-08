import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { HostKeySchema } from '@impz/api';
import type { HostKey } from '@impz/api';
import { exportJWK } from 'jose';
import type { PeerSigner } from '../../imp-ops/moves/peer-signer';
import type { TrustedIssuerRecord } from '../../platform/db/list-trusted-issuers';

export interface StubPeerHost {
  readonly issuer: string;
  readonly key: HostKey;

  // the host's signer, which trusts the hosts it was given, by issuer
  readonly signer: PeerSigner;
}

// the DER prefix of an ed25519 private key in PKCS8, which a 32-byte seed completes
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// A peer host with a key of its own, for a test of the signed calls that runs no impd. Its signer
// reads the issuers it trusts from the list given, at each call, so a test can change that list.
// A `seed` gives the same key to every process that passes it.
export async function createStubPeerHost(
  trusted: TrustedIssuerRecord[] = [],
  now: () => number = Date.now,
  seed?: string,
): Promise<StubPeerHost> {
  const privateKey: KeyObject =
    seed === undefined
      ? generateKeyPairSync('ed25519').privateKey
      : createPrivateKey({
          key: Buffer.concat([ED25519_PKCS8_PREFIX, createHash('sha256').update(seed).digest()]),
          format: 'der',
          type: 'pkcs8',
        });

  const issuer = `host:${
    seed === undefined
      ? randomBytes(16).toString('hex')
      : createHash('sha256').update(`issuer:${seed}`).digest('hex').slice(0, 32)
  }`;

  const key = HostKeySchema.parse({
    ...(await exportJWK(createPublicKey(privateKey))),
    alg: 'EdDSA',
    use: 'sig',
    kid: issuer,
  });

  return {
    issuer,
    key,
    signer: {
      issuer,
      sign: (bytes) => new Uint8Array(sign(null, bytes, privateKey)),
      readIssuer: (wanted) =>
        Promise.resolve(trusted.find((record) => record.issuer === wanted) ?? null),
      now,
    },
  };
}

export function buildTrustedRecord(
  host: Readonly<StubPeerHost>,
  name: string,
): TrustedIssuerRecord {
  return { issuer: host.issuer, kind: 'host', name, keys: [host.key], createdAt: new Date(0) };
}
