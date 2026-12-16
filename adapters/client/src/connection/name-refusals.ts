import type { ClientContext } from '@orpc/client';
import type { RPCLinkOptions } from '@orpc/client/fetch';
import { toStatusNamedError } from './to-status-named-error';

type LinkInterceptor = NonNullable<RPCLinkOptions<ClientContext>['interceptors']>[number];

export async function nameRefusals(
  call: Parameters<LinkInterceptor>[0],
): Promise<Awaited<ReturnType<LinkInterceptor>>> {
  try {
    return await call.next();
  } catch (error) {
    throw toStatusNamedError(error);
  }
}
