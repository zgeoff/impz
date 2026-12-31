import { isIP } from 'node:net';
import { HostUrlSchema } from '@impz/api';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';

// The URL of a host's impd as its bare origin, when it is a credential-free literal tailnet address
// with no path. A trust and each dial of a move both check it. A host name is refused, because its
// DNS lookup could send the bytes off the tailnet.
export function parsePeerOrigin(
  url: string,
  isPeerAddress: (address: string) => boolean,
): string | Refused {
  const parsed = HostUrlSchema.safeParse(url);

  if (!parsed.success) {
    return buildRefused(
      'BAD_REQUEST',
      'a host URL is an http or https address with no credentials, path, query or fragment',
    );
  }

  const host = new URL(parsed.data).hostname.replaceAll(/^\[|\]$/gu, '');

  return isIP(host) !== 0 && isPeerAddress(host)
    ? parsed.data
    : buildRefused('BAD_REQUEST', `${parsed.data}: a move goes only to a literal tailnet address`);
}
