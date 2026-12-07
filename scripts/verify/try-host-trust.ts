import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { HostKeySchema } from '@impz/api';
import { ORPCError } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

const PEER_NAME = 'wv-peer';

// Reads this host's key, trusts a new Ed25519 key as wv-peer, lists it, is refused a second,
// different key under that name, untrusts it, and lists none. A wv-peer left by an earlier run is
// untrusted first.
export async function tryHostTrust(endpoints: Endpoints): Promise<{
  readonly issuer: string;
  readonly thumbprint: string;
  readonly listed: readonly string[];
  readonly refused: string;
  readonly remaining: readonly string[];
}> {
  const operator = await createRunClient(endpoints);
  const own = await operator.hosts.readKey();

  await operator.hosts.untrust({ name: PEER_NAME }).catch(ignoreMissing);
  await operator.hosts.trust({ name: PEER_NAME, key: buildPeerKey() });

  const trusted = await operator.hosts.list();

  const refusal = await operator.hosts
    .trust({ name: PEER_NAME, key: buildPeerKey() })
    .then(() => 'allowed', readCode);

  await operator.hosts.untrust({ name: PEER_NAME });

  const remaining = await operator.hosts.list();

  return {
    issuer: own.issuer,
    thumbprint: own.thumbprint,
    listed: trusted.map((host) => host.name).filter((name) => name === PEER_NAME),
    refused: refusal,
    remaining: remaining.map((host) => host.name).filter((name) => name === PEER_NAME),
  };
}

function ignoreMissing(error: unknown): void {
  if (!(error instanceof ORPCError && error.code === 'NOT_FOUND')) {
    throw error;
  }
}

function buildPeerKey() {
  const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });

  return HostKeySchema.parse({
    ...jwk,
    alg: 'EdDSA',
    use: 'sig',
    kid: `host:${randomBytes(16).toString('hex')}`,
  });
}

function readCode(error: unknown): string {
  const code: unknown = error instanceof ORPCError ? error.code : undefined;

  return typeof code === 'string' ? code : 'failed';
}
