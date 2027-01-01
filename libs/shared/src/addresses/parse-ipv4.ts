import { IPv4 } from 'ipaddr.js';
import { toPlainOctets } from '../bytes/to-plain-octets';
import { parseAddress } from './parse-address';
import { parseCidr } from './parse-cidr';

export interface Subnet {
  readonly network: number;
  readonly prefixLength: number;
}

export function parseIpv4(text: string, allowMapped = false): number | null {
  const address = parseAddress(text);

  if (address instanceof IPv4) {
    return toIpv4Number(address);
  }

  // Node writes an IPv4 peer of a dual-stack socket as ::ffff:a.b.c.d
  return allowMapped && address?.isIPv4MappedAddress() === true
    ? toIpv4Number(address.toIPv4Address())
    : null;
}

// an operator's setting can hold an octet with a leading zero, such as 010,
// which impd reads as decimal and the strict parser refuses
export function formatCidr4(text: string): string | null {
  const parsed = parseCidr(toPlainOctets(text));

  if (parsed === null || !(parsed.address instanceof IPv4)) {
    return null;
  }

  const ip = toIpv4Number(parsed.address);

  return formatSubnet({ network: ip - (ip % 2 ** (32 - parsed.bits)), prefixLength: parsed.bits });
}

export function formatSubnet(subnet: Subnet): string {
  return `${formatIpv4(subnet.network)}/${String(subnet.prefixLength)}`;
}

export function formatIpv4(address: number): string {
  return splitOctets(address).join('.');
}

export function splitOctets(address: number): readonly number[] {
  return [
    Math.floor(address / 2 ** 24) % 256,
    Math.floor(address / 2 ** 16) % 256,
    Math.floor(address / 2 ** 8) % 256,
    address % 256,
  ];
}

export function toIpv4Number(address: IPv4): number {
  return address.octets.reduce((acc, octet) => acc * 256 + octet, 0);
}
