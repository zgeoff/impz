import { MoveOfferReplySchema } from '@impz/api';
import type { FetchHook } from './create-move-hosts';

export function makeStubSwitchedStorageTarget(storage: 'xfs' | 'zfs'): FetchHook {
  return async (request, forward, hosts) => {
    const response = await forward();

    if (!request.url.endsWith('/move/offer')) {
      return response;
    }

    const body: unknown = await response.json();

    const reply = MoveOfferReplySchema.parse(body);

    return hosts.signAnswer(Response.json({ ...reply, storage }, { status: response.status }));
  };
}
