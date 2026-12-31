import { buildForbiddenError } from '../platform/errors/build-not-found-error';
import { readRequestFacts } from './read-request-facts';
import type { Caller, OpenCall } from './types';

export function createOpenCallHandler(
  answerCall: (request: Request, call: OpenCall) => Promise<Response | null>,
) {
  return {
    respond: async (
      request: Request,
      peerAddress: string | null = null,
      inProcess?: Caller,
    ): Promise<Response | null> => {
      const from = readRequestFacts(request, {
        listener: 'api',
        peerAddress,
        takesCookies: true,
        ...(inProcess !== undefined && { inProcess }),
      });

      const cookies: string[] = [];

      const response = await answerCall(request, {
        signal: request.signal,
        setCookie: (cookie) => {
          if (!from.isSameOrigin) {
            throw buildForbiddenError('cross-origin');
          }

          cookies.push(cookie);
        },
        from,
      });

      for (const cookie of cookies) {
        response?.headers.append('set-cookie', cookie);
      }

      return response;
    },
  };
}
