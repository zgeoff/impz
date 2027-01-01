import { IPv6 } from 'ipaddr.js';
import { parseAddress } from './parse-address';
import { parseCidr } from './parse-cidr';

const GROUPS = 8;
const GROUP_BITS = 16n;

export function parseIpv6(text: string): bigint | null {
  const address = parseAddress(text);

  return address instanceof IPv6 ? toIpv6Number(address) : null;
}

export function formatIpv6(address: bigint): string {
  const groups = Array.from({ length: GROUPS }, (_, index) =>
    Number((address >> (GROUP_BITS * BigInt(GROUPS - 1 - index))) & 0xff_ffn),
  );

  return new IPv6(groups).toRFC5952String();
}

export function formatCidr6(text: string): string | null {
  const parsed = parseCidr(text);

  if (parsed === null || !(parsed.address instanceof IPv6)) {
    return null;
  }

  const hostBits = BigInt(128 - parsed.bits);
  const network = (toIpv6Number(parsed.address) >> hostBits) << hostBits;

  return `${formatIpv6(network)}/${String(parsed.bits)}`;
}

export function findMappedIpv4(address: string): string | null {
  const parsed = parseAddress(address);

  return parsed instanceof IPv6 && parsed.isIPv4MappedAddress()
    ? parsed.toIPv4Address().toString()
    : null;
}

export function toIpv6Number(address: IPv6): bigint {
  return address.parts.reduce((acc, group) => (acc << GROUP_BITS) + BigInt(group), 0n);
}
