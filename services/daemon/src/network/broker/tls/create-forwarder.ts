import { getErrorMessage } from '@impz/shared';
import type { Logger } from '@logtape/logtape';
import { ignoreRejection } from '@zgeoff/std';
import type { NewAuditEntry } from '../../../platform/db/write-audit-entry';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { tapStream } from '../../../platform/process/tap-stream';
import type { StreamEnd } from '../../../platform/process/tap-stream';
import { isRequestInFilter } from '../../../platform/secrets/is-request-in-filter';
import type { Credential } from '../../../services/secrets-and-grants/credentials/types';
import { admitRequest, isMintRefusal, refuseMint } from './admit-request';
import type { AdmitDeps } from './admit-request';
import { buildCredentialedHeaders } from './build-credentialed-headers';
import { buildEndToEndHeaders } from './build-end-to-end-headers';
import { findIdentityToken } from './find-identity-token';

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

  readonly refreshAfterRejection?: (
    secretName: string,
    refreshedAt: number | null,
  ) => Promise<boolean>;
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

    const sendWith = async (sent: Readonly<Credential>): Promise<Response> => {
      const counts = { requestBytes: 0, responseBytes: 0 };

      const sendAudit = (status: number): void => {
        deps.recordAudit({
          impId: deps.impId,
          impName: deps.impName,
          secretName: sent.secretName,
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

      const upstream: Upstream =
        sent.upstream === null
          ? deps.resolveUpstream(deps.host)
          : { origin: sent.upstream, ca: null };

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

    if (response.status === 401 && credential.installation !== null) {
      const rejected = credential.installation;

      // a body streamed upstream is consumed, so only a request without one is sent again, and a
      // grant that changed since admission gets no new mint
      const canRetry = request.body === null ? await credential.probeCurrent() : false;

      if (!(await rejected.reject(canRetry)) || !canRetry) {
        return response;
      }

      const renewed = await deps.findCredential(deps.impId, deps.host, {
        method: request.method,
        path: url.pathname,
      });

      if (renewed !== null && isMintRefusal(renewed)) {
        // the token that was refused is gone and no other could be minted
        try {
          await response.body?.cancel();
        } catch {}

        return refuseMint(deps, request, { started, auditPath }, renewed);
      }

      if (
        renewed === null ||
        renewed.installation === null ||
        renewed.installation.token === rejected.token ||
        (renewed.filter !== null &&
          !isRequestInFilter(renewed.filter, request.method, url.pathname))
      ) {
        return response;
      }

      // the grant may have changed during the mint; nothing awaits between this check and the
      // send, so the 401's body is cancelled without waiting
      const isRejectedCurrent = await credential.probeCurrent();
      const isRenewedCurrent = await renewed.probeCurrent();

      if (!isRejectedCurrent || !isRenewedCurrent) {
        return response;
      }

      ignoreRejection(response.body?.cancel(), 'nothing reads the body of the refused call');

      const resent = await sendWith(renewed);

      // the new token is refused too: it is forgotten, and no third is minted
      if (resent.status === 401) {
        await renewed.installation.reject(false);
      }

      return resent;
    }

    if (
      response.status !== 401 ||
      credential.oauth === null ||
      deps.refreshAfterRejection === undefined
    ) {
      return response;
    }

    const refreshing = deps.refreshAfterRejection(
      credential.secretName,
      credential.oauth.refreshedAt,
    );

    // a body streamed upstream is consumed, so only a request without one is
    // sent again
    if (request.body !== null) {
      return response;
    }

    if (!(await refreshing)) {
      return response;
    }

    const renewed = await deps.findCredential(deps.impId, deps.host, {
      method: request.method,
      path: url.pathname,
    });

    if (
      renewed === null ||
      isMintRefusal(renewed) ||
      renewed.oauth === null ||
      renewed.oauth.refreshedAt === credential.oauth.refreshedAt ||
      (renewed.filter !== null && !isRequestInFilter(renewed.filter, request.method, url.pathname))
    ) {
      return response;
    }

    // the grant may have changed during the refresh; nothing awaits between this check and the
    // send, so the 401's body is cancelled without waiting
    const isRefusedCurrent = await credential.probeCurrent();
    const isRefreshedCurrent = await renewed.probeCurrent();

    if (!isRefusedCurrent || !isRefreshedCurrent) {
      return response;
    }

    ignoreRejection(response.body?.cancel(), 'nothing reads the body of the refused call');

    return sendWith(renewed);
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

// an upstream that hung up mid-body fails the cancel, and the body is discarded either way
