import { parseAddress } from '@impz/shared/addresses/parse-address';
import { IPv6 } from 'ipaddr.js';

// The address that a lease's outsideIp is compared with: the source of a connection or datagram,
// with an IPv4-mapped IPv6 address unmapped, since Node writes an IPv4 peer of a dual-stack socket
// as ::ffff:a.b.c.d. Null when the text is no address.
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
