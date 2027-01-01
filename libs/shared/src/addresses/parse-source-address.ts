import { IPv6 } from 'ipaddr.js';
import { parseAddress } from './parse-address';

// An IPv4-mapped IPv6 address is unmapped, since Node writes an IPv4 peer of a dual-stack socket as
// ::ffff:a.b.c.d.
export function parseSourceAddress(text: string): string | null {
  const address = parseAddress(text);

  if (address === null) {
    return null;
  }

  if (!(address instanceof IPv6)) {
    return address.toString();
  }

  return address.isIPv4MappedAddress()
    ? address.toIPv4Address().toString()
    : address.toRFC5952String();
}
