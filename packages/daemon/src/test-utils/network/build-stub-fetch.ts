import { mock } from 'bun:test';
import type { Mock } from 'bun:test';

type SendRequest = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;

// a fetch that records each call and answers it with `respond`; no request leaves the process
export function buildStubFetch(
  respond: (...args: Parameters<SendRequest>) => Response | Promise<Response>,
): typeof fetch & Mock<SendRequest> {
  const send = mock<SendRequest>((input, init) => Promise.resolve(respond(input, init)));

  return Object.assign(send, { preconnect: () => {} });
}
