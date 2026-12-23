import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { HostKeySchema } from '@impz/api';
import { ORPCError } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { toSettledResult } from '@zgeoff/std';
import { createRunClient } from './create-run-client.ts';

const PEER_NAME = 'wv-peer';
const PEER_URL = 'http://100.64.0.99:7070';

// Trusts a new key as wv-peer with a URL, lists it, trusts it again with and without isGrantsKept,
// is refused another key and another URL, untrusts it, and lists none. A wv-peer left by an earlier
// run is untrusted first.
export async function tryHostTrust(endpoints: Endpoints): Promise<{
  readonly issuer: string;
  readonly thumbprint: string;
  readonly listed: readonly string[];
  readonly url: string | null;
  readonly grantsKept: readonly boolean[];
  readonly refused: string;
  readonly refusedUrl: string;
  readonly remaining: readonly string[];
}> {
  const operator = await createRunClient(endpoints);
  const own = await operator.hosts.readKey();

  await operator.hosts.untrust({ name: PEER_NAME }).catch(ignoreMissing);

  const key = buildPeerKey();

  await operator.hosts.trust({ name: PEER_NAME, key, url: PEER_URL });

  const trusted = await operator.hosts.listTrusted();

  const grantsOn = await operator.hosts.trust({
    name: PEER_NAME,
    key,
    url: PEER_URL,
    isGrantsKept: true,
  });

  const grantsOff = await operator.hosts.trust({ name: PEER_NAME, key, url: PEER_URL });

  const rekeyed = await toSettledResult(
    operator.hosts.trust({ name: PEER_NAME, key: buildPeerKey() }),
  );

  const moved = await toSettledResult(
    operator.hosts.trust({ name: PEER_NAME, key, url: 'http://100.64.0.98:7070' }),
  );

  await operator.hosts.untrust({ name: PEER_NAME });

  const remaining = await operator.hosts.listTrusted();

  return {
    issuer: own.issuer,
    thumbprint: own.thumbprint,
    listed: trusted.map((host) => host.name).filter((name) => name === PEER_NAME),
    url: trusted.find((host) => host.name === PEER_NAME)?.url ?? null,
    grantsKept: [grantsOn.isGrantsKept, grantsOff.isGrantsKept],
    refused: rekeyed.status === 'fulfilled' ? 'allowed' : readCode(rekeyed.reason),
    refusedUrl: moved.status === 'fulfilled' ? 'allowed' : readCode(moved.reason),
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
