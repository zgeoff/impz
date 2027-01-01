import { parseCidr } from '@impz/shared/addresses/parse-cidr';
import { formatIpv6, toIpv6Number } from '@impz/shared/addresses/parse-ipv6';
import { IPv6 } from 'ipaddr.js';

const PREFIX_LENGTH = 64;

export const GATEWAY_IP6 = 'fe80::1';

export interface Prefix64 {
  readonly network: bigint;

  readonly text: string;
}

export function parsePrefix64(cidr: string): Prefix64 | null {
  const parsed = parseCidr(cidr);
  const network = parsed?.address instanceof IPv6 ? toIpv6Number(parsed.address) : null;

  if (
    network === null ||
    !cidr.endsWith(`/${String(PREFIX_LENGTH)}`) ||
    network % 2n ** 64n !== 0n
  ) {
    return null;
  }

  return { network, text: `${formatIpv6(network)}/${String(PREFIX_LENGTH)}` };
}

export function buildUlaPrefix(random: Uint8Array): Prefix64 {
  if (random.length < 5) {
    throw new Error('a ULA global ID needs 5 random bytes');
  }

  const globalId = [...random.subarray(0, 5)].reduce((acc, byte) => (acc << 8n) + BigInt(byte), 0n);
  const network = ((0xfdn << 40n) + globalId) << 80n;

  return { network, text: `${formatIpv6(network)}/${String(PREFIX_LENGTH)}` };
}

export function deriveGuestIp6(prefix: Readonly<Prefix64>, guestIpv4: number): string {
  return formatIpv6(prefix.network + BigInt(guestIpv4));
}
