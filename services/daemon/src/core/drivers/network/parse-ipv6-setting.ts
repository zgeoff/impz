import { parsePrefix64 } from './derive-guest-ip6';
import type { Ipv6Setting } from './types';

export function parseIpv6Setting(text: string): Ipv6Setting {
  if (text === 'auto' || text === 'off') {
    return { kind: text };
  }

  const prefix = parsePrefix64(text);

  if (prefix === null) {
    throw new Error(`IMP_SUBNET6 must be auto, off or an IPv6 /64, got ${text}`);
  }

  return { kind: 'routed', prefix };
}
