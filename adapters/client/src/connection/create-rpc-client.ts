import type { ImpContract } from '@impz/api';
import { createORPCClient } from '@orpc/client';
import type { ClientContext } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RPCLinkOptions } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import { buildLinkTarget } from './build-link-target';
import { buildStatusError } from './build-status-error';
import { nameRefusals } from './name-refusals';
import type { StartTimer } from './send-long-call';
import { sendRpcRequest } from './send-rpc-request';

export type RpcClient = RouterContractClient<ImpContract>;

export interface RpcClientOptions {
  readonly url: string;
  readonly startTimer?: StartTimer;
  readonly token: string | null;
  readonly fetch?: (request: Request) => Promise<Response>;
}

type LinkFetch = NonNullable<RPCLinkOptions<ClientContext>['fetch']>;

export function createRpcClient(options: Readonly<RpcClientOptions>): RpcClient {
  const sendRequest: LinkFetch = async (url, linkInit, _options, path) => {
    const request = new Request(url, { ...linkInit, redirect: 'manual' });

    const response = await sendRpcRequest(options, request, path.join('.'));

    if (response.ok || isJson(response.headers.get('content-type'))) {
      return response;
    }

    await response.body?.cancel();

    throw buildStatusError('UNEXPECTED_ANSWER', {
      status: response.status,
      message: `impd answered with ${String(response.status)}`,
    });
  };

  return createORPCClient(
    new RPCLink({
      ...buildLinkTarget(options.url),
      interceptors: [nameRefusals],
      headers: options.token === null ? {} : { authorization: `Bearer ${options.token}` },
      fetch: sendRequest,
    }),
  );
}

function isJson(contentType: string | null): boolean {
  return (contentType ?? '').startsWith('application/json');
}
