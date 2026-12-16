import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { signPeerRequest } from '../../imp-ops/moves/sign-peer-request';

interface SignedPeerRequestInit {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string;

  // the clock the signature reads, for a host whose clock a test advanced
  readonly now?: () => number;
}

// A peer request as the host would send it, signed with that host's key at its clock.
export function buildSignedPeerRequest(
  host: Readonly<Pick<TestImpd, 'impd' | 'now'>>,
  url: string,
  init: Readonly<SignedPeerRequestInit> = {},
): Request {
  const bytes = typeof init.body === 'string' ? new TextEncoder().encode(init.body) : init.body;

  const headers = signPeerRequest(
    {
      issuer: host.impd.trust.self.issuer,
      sign: host.impd.trust.sign,
      now: init.now ?? host.now,
    },
    { url, headers: init.headers ?? {}, bytes },
  );

  return new Request(url, { method: 'POST', headers, ...(bytes !== undefined && { body: bytes }) });
}
