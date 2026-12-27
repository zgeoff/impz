import { sessionContract } from '@impz/api';
import { ORPCError, implement, onError } from '@orpc/server';
import type { Router } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import { setCookie } from '@orpc/server/helpers';
import { ResponseHeadersHandlerPlugin } from '@orpc/server/plugins';
import invariant from 'tiny-invariant';
import type { OpenCall } from '../../api/types';
import type { TokenStore } from '../../identity/auth/token-store';
import { buildForbiddenError } from '../../platform/errors/build-not-found-error';
import { isAllowedOrigin } from '../../platform/http/is-allowed-origin';
import {
  SESSION_MAX_AGE_S,
  buildClearedSessionCookies,
  buildSessionCookie,
  buildSessionValue,
  readSessionCookies,
} from '../../platform/http/session-cookie';
import type { SessionCookie } from '../../platform/http/session-cookie';
import { findTokenID } from '../../platform/principal/find-token-id';
import { ERROR_STATUS_MAP } from '../error-status-map';
import { toORPCError } from '../to-orpc-error';
import { withInternalErrors } from '../with-internal-errors';

export interface SessionHandlerDeps {
  readonly open?: Readonly<Record<string, Router<OpenCall>>>;
  readonly tokens: TokenStore;
  readonly rootToken: string;
  readonly now: () => number;
  readonly onLogout?: () => void;
  readonly logFailure?: (failure: unknown) => void;
}

interface SessionContext {
  readonly request: Request;
  readonly resHeaders?: Headers;
}

export function createSessionHandler(deps: Readonly<SessionHandlerDeps>) {
  const base = implement(sessionContract).$context<SessionContext>();

  const session = base.use((options) => {
    if (!isAllowedOrigin(options.context.request, { kind: 'same-origin' })) {
      throw toORPCError(buildForbiddenError('cross-origin'));
    }

    return options.next();
  });

  const auth = session.auth;

  // the middleware is on each procedure already, and a router of `session` would add it again
  const router = base.router({
    auth: {
      login: auth.login.handler((options) => {
        const principal = deps.tokens.authenticate(options.input.token);
        const tokenId = principal === null ? null : findTokenID(principal);

        if (tokenId === null) {
          throw new ORPCError('UNAUTHORIZED');
        }

        const value = buildSessionValue(deps.rootToken, {
          tokenId,
          expiresAt: deps.now() + SESSION_MAX_AGE_S * 1000,
        });

        writeCookie(options.context, buildSessionCookie(value, isSecure(options.context.request)));

        return {};
      }),
      logout: auth.logout.handler((options) => {
        for (const cookie of buildClearedSessionCookies(isSecure(options.context.request))) {
          writeCookie(options.context, cookie);
        }

        deps.onLogout?.();

        return {};
      }),
    },
  });

  const handler = new RPCHandler(router, {
    errorStatuses: { ...ERROR_STATUS_MAP },
    plugins: [new ResponseHeadersHandlerPlugin()],
    interceptors: [
      onError((failure) => {
        if (!(failure instanceof ORPCError)) {
          deps.logFailure?.(failure);
        }
      }),
    ],
    clientInterceptors: [
      (call) =>
        withInternalErrors(
          () => call.next(),
          (failure) => {
            deps.logFailure?.(failure);
          },
        ),
    ],
  });

  const publicHandler =
    deps.open && Object.keys(deps.open).length > 0
      ? new RPCHandler(deps.open, {
          errorStatuses: { ...ERROR_STATUS_MAP },
          clientInterceptors: [
            (call) =>
              withInternalErrors(
                async () => {
                  try {
                    return await call.next();
                  } catch (error) {
                    throw toORPCError(error);
                  }
                },
                (failure) => deps.logFailure?.(failure),
              ),
          ],
        })
      : null;

  return {
    respond: async (
      request: Request,
      peerAddress: string | null = null,
    ): Promise<Response | null> => {
      const handled = await handler.handle(request, { prefix: '/rpc', context: { request } });

      if (handled.matched) {
        return handled.response;
      }

      if (publicHandler === null) {
        return null;
      }

      const authorization = request.headers.get('authorization');
      const cookies: string[] = [];
      const isSameOrigin = isAllowedOrigin(request, { kind: 'same-origin' });

      const answer = await publicHandler.handle(request, {
        prefix: '/rpc',
        context: {
          signal: request.signal,
          setCookie: (cookie: string) => {
            if (!isSameOrigin) {
              throw buildForbiddenError('cross-origin');
            }

            cookies.push(cookie);
          },
          from: {
            bearer: authorization?.match(/^Bearer (?<token>.+)$/iu)?.groups?.['token'] ?? null,
            listener: 'api',
            sessionCookies: readSessionCookies(request.headers.get('cookie')),
            takesCookies: true,
            isSameOrigin,
            peerAddress: peerAddress ?? '',
            inProcess: null,
          },
        },
      });

      if (!answer.matched) {
        return null;
      }

      for (const cookie of cookies) {
        answer.response.headers.append('set-cookie', cookie);
      }

      return answer.response;
    },
  };
}

function writeCookie(context: SessionContext, cookie: SessionCookie): void {
  // the response headers plugin puts the headers in every call's context
  invariant(context.resHeaders);
  setCookie(context.resHeaders, cookie.name, cookie.value, cookie.options);
}

// A TLS front such as tailscale serve sets x-forwarded-proto, but any client
// can send that header, so it only adds Secure to the cookie and never
// decides what a request may do.
function isSecure(request: Request): boolean {
  return (
    new URL(request.url).protocol === 'https:' ||
    request.headers.get('x-forwarded-proto') === 'https'
  );
}
