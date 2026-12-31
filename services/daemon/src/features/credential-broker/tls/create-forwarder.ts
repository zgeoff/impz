import { isDeepStrictEqual } from 'node:util';
import { getErrorMessage } from '@impz/shared';
import type { Logger } from '@logtape/logtape';
import { ignoreRejection } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { tapStream } from '../../../platform/process/tap-stream';
import type { StreamEnd } from '../../../platform/process/tap-stream';
import type {
  Completed,
  Credentials,
} from '../../../services/secrets-and-grants/credentials/types';
import type { NewAuditEntry } from '../audit/types';
import { admitRequest, isTokenRefusal, refuseToken } from './admit-request';
import type { AdmitDeps } from './admit-request';
import { buildCredentialedHeaders } from './build-credentialed-headers';
import { buildEndToEndHeaders } from './build-end-to-end-headers';
import { buildGuestGoneAnswer } from './build-guest-gone-answer';
import { findIdentityToken } from './find-identity-token';
import { pickUpstream } from './pick-upstream';

export interface Upstream {
  readonly origin: string;
  readonly ca: readonly string[] | null;
}

export type ResolveUpstream = (host: string) => Upstream;

interface UpstreamInit {
  readonly method: string;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly redirect: 'manual';
  readonly decompress: false;
  readonly tls?: { readonly ca: readonly string[] };
}

export type UpstreamFetch = (url: string, init: UpstreamInit) => Promise<Response>;

export interface ForwardDeps {
  readonly impId: string;
  readonly impName: string;
  readonly host: string;

  readonly findCredential: AdmitDeps['findCredential'];
  readonly resolveUpstream: ResolveUpstream;
  readonly recordAudit: (entry: NewAuditEntry) => void;
  readonly now: () => number;
  readonly fetch: UpstreamFetch;

  // null: impd has no issuer, so the rule gets no token
  readonly mintIdentityToken?: (audience: string) => string | null;
  readonly logger?: Pick<Logger, 'warning'>;
  readonly rejectCredential: Credentials['rejectCredential'];
}

export function createForwarder(deps: ForwardDeps): (request: Request) => Promise<Response> {
  const fetchUpstream = deps.fetch;
  const logger = deps.logger ?? getImpdLogger('broker');

  return async (request) => {
    const started = performance.now();

    const admission = await admitRequest(deps, request, started, 'request');

    if (admission.kind === 'refused') {
      return admission.response;
    }

    const credential = admission.credential;
    const url = admission.url;
    const auditPath = admission.auditPath;

    const sendWith = async (sent: Completed): Promise<Response> => {
      if (request.signal.aborted) {
        return buildGuestGoneAnswer();
      }

      const counts = { requestBytes: 0, responseBytes: 0 };

      const sendAudit = (status: number): void => {
        deps.recordAudit({
          impId: deps.impId,
          impName: deps.impName,
          secretName: sent.secret,
          at: new Date(deps.now()),
          method: request.method,
          host: deps.host,
          path: auditPath,
          status,
          requestBytes: counts.requestBytes,
          responseBytes: counts.responseBytes,
          durationMs: Math.round(performance.now() - started),
          reason: null,
        });
      };

      const upstream = pickUpstream(deps, sent);

      const body =
        request.body === null
          ? null
          : countBytes(request.body, (bytes) => {
              counts.requestBytes = bytes;
            });

      let response: Response;

      try {
        response = await fetchUpstream(`${upstream.origin}${url.pathname}${url.search}`, {
          method: request.method,
          headers: buildCredentialedHeaders(request.headers, sent, findIdentityToken(deps, sent)),
          body,
          redirect: 'manual',

          // the guest asked for the encoding; it gets the bytes as sent
          decompress: false,
          ...(upstream.ca !== null && { tls: { ca: upstream.ca } }),
        });
      } catch {
        sendAudit(502);

        return new Response(`could not reach ${deps.host}\n`, { status: 502 });
      }

      const responseBody =
        response.body === null
          ? null
          : countBytes(response.body, (bytes, end) => {
              counts.responseBytes = bytes;

              sendAudit(response.status);

              if (end.kind === 'error') {
                logger.warning('the upstream closed {method} {host}{path} mid-stream: {reason}', {
                  imp: deps.impName,
                  method: request.method,
                  host: deps.host,
                  path: url.pathname,
                  reason: getErrorMessage(end.error),
                });
              }
            });

      if (responseBody === null) {
        sendAudit(response.status);
      }

      return new Response(responseBody, {
        status: response.status,
        statusText: response.statusText,
        headers: [...buildEndToEndHeaders(response.headers)],
      });
    };

    const response = await sendWith(credential);

    if (response.status !== 401) {
      return response;
    }

    const rejecting = deps.rejectCredential(credential);

    // a body streamed upstream is consumed, so only a request without one is sent again
    if (request.body !== null) {
      ignoreRejection(rejecting, 'the next request reads the credential again');

      return response;
    }

    if (!(await rejecting)) {
      return response;
    }

    const renewed = await deps.findCredential(deps.impId, deps.host, {
      method: request.method,
      path: url.pathname,
    });

    if (
      renewed === null ||
      (isRefused(renewed) ? !isTokenRefusal(renewed) : !isRenewal(credential, renewed))
    ) {
      return response;
    }

    // nothing awaits between the read of the credential and the send, so the 401's body is
    // cancelled without waiting
    ignoreRejection(response.body?.cancel(), 'nothing reads the body of the refused call');

    if (isRefused(renewed)) {
      return refuseToken(deps, request, { started, auditPath }, renewed);
    }

    const resent = await sendWith(renewed);

    if (resent.status === 401) {
      ignoreRejection(
        deps.rejectCredential(renewed),
        'the next request reads the credential again',
      );
    }

    return resent;
  };
}

function countBytes(
  body: ReadableStream<Uint8Array>,
  onEnd: (bytes: number, end: StreamEnd) => void,
): ReadableStream<Uint8Array> {
  const state = { bytes: 0 };

  return tapStream(body, {
    onChunk: (chunk) => {
      state.bytes += chunk.byteLength;
    },
    onEnd: (end) => {
      onEnd(state.bytes, end);
    },
  });
}

// Whether a second credential is a new one of the same secret. A refresh that could not be saved
// leaves the refused one in place, and a grant of another secret serves only new requests.
function isRenewal(refused: Completed, second: Completed): boolean {
  return second.secret === refused.secret && !isDeepStrictEqual(second.headers, refused.headers);
}
