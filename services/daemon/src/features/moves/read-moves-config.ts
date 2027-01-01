import { buildRangeMatcher } from '@impz/shared/addresses/build-range-matcher';
import * as z from 'zod';
import { buildPeerRanges, parsePeerUrlAddress } from './peers/build-peer-ranges';

export const MovesEnvSchema = z.object({
  IMP_PEER_URL: z.url().optional(),
  IMP_MOVE_TEST_CIDR: z.cidrv4().optional(),
  IMP_MOVE_SETS: z.enum(['true', 'false']).default('true'),
});

export interface MovesConfig {
  // where other hosts call this one, and null for its tailnet address
  readonly peerUrl: string | null;
  readonly testCidr: string | null;

  // whether this host sends and takes moves
  readonly sets: boolean;
}

export function readMovesConfig(env: z.infer<typeof MovesEnvSchema>, isE2e: boolean): MovesConfig {
  const testCidr = env.IMP_MOVE_TEST_CIDR ?? null;
  const peerUrl = env.IMP_PEER_URL ?? null;

  if (testCidr !== null) {
    checkTestCidr(testCidr, isE2e);
  }

  if (peerUrl !== null) {
    checkPeerUrl(peerUrl, testCidr, isE2e);
  }

  return { peerUrl, testCidr, sets: env.IMP_MOVE_SETS === 'true' };
}

const isPrivate4 = buildRangeMatcher(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']);

function checkTestCidr(testCidr: string, isE2e: boolean): void {
  if (!isE2e) {
    throw new Error(
      'IMP_MOVE_TEST_CIDR opens moves off the tailnet, and only an e2e host may set it',
    );
  }

  const [address = '', prefix = ''] = testCidr.split('/');

  if (Number(prefix) < 16 || !isPrivate4(address)) {
    throw new Error(`IMP_MOVE_TEST_CIDR must be a private range of /16 or narrower: ${testCidr}`);
  }
}

// The peer URL is checked against the ranges a source sends to here, so a source never
// refuses it late.
function checkPeerUrl(peerUrl: string, testCidr: string | null, isE2e: boolean): void {
  const address = parsePeerUrlAddress(peerUrl);

  if (address === null) {
    throw new Error(`IMP_PEER_URL must name a literal address, not a name: ${peerUrl}`);
  }

  if (!buildPeerRanges(testCidr).isAllowed(address)) {
    throw new Error(
      `IMP_PEER_URL must name a tailnet address${isE2e ? ' or one in IMP_MOVE_TEST_CIDR' : ''}: ${peerUrl}`,
    );
  }
}
