import type { AuditRefusal } from '@impz/api';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { NewAuditEntry } from '../../../platform/db/write-audit-entry';
import type {
  Completed,
  OutgoingRequest,
} from '../../../services/secrets-and-grants/credentials/types';

export interface AdmitDeps {
  readonly impId: string;
  readonly impName: string;
  readonly host: string;

  readonly findCredential: (
    impId: string,
    host: string,
    request: Readonly<Omit<OutgoingRequest, 'host'>>,
  ) => Promise<Completed | Refused | null>;
  readonly recordAudit: (entry: NewAuditEntry) => void;
  readonly now: () => number;
}

export type Admission =
  | { readonly kind: 'refused'; readonly response: Response }
  | {
      readonly kind: 'admitted';
      readonly credential: Completed;
      readonly url: URL;

      readonly auditPath: string;
    };

const MAX_AUDIT_PATH = 512;

export async function admitRequest(
  deps: AdmitDeps,
  request: Request,
  started: number,
  kind: 'request' | 'upgrade',
): Promise<Admission> {
  const url = new URL(request.url);

  const auditPath = url.pathname.slice(0, MAX_AUDIT_PATH);

  const refuse = (
    status: number,
    message: string,
    reason: AuditRefusal,
    detail: string | null = null,
  ): Admission => ({
    kind: 'refused',
    response: refuseRequest(
      deps,
      request,
      { started, auditPath },
      { status, message, reason, detail },
    ),
  });

  if (findHostName(request.headers.get('host')) !== deps.host) {
    return refuse(421, `this connection is for ${deps.host}`, 'wrong-host');
  }

  // the upstream handshake is always a GET, so the filter must see a GET
  if (kind === 'upgrade' && request.method !== 'GET') {
    return refuse(400, 'a websocket upgrade must be a GET', 'websocket');
  }

  const credential = await deps.findCredential(deps.impId, deps.host, {
    method: request.method,
    path: url.pathname,
  });

  if (credential === null) {
    return refuse(403, `no credential is granted for ${deps.host}`, 'no-grant');
  }

  if (isRefused(credential)) {
    return isTokenRefusal(credential)
      ? {
          kind: 'refused',
          response: refuseToken(deps, request, { started, auditPath }, credential),
        }
      : refuse(403, credential.message, 'outside-filter');
  }

  return { kind: 'admitted', credential, url, auditPath };
}

interface RequestTiming {
  readonly started: number;
  readonly auditPath: string;
}

interface Refusal {
  readonly status: number;
  readonly message: string;
  readonly reason: AuditRefusal;
  readonly detail: string | null;
}

function refuseRequest(
  deps: AdmitDeps,
  request: Request,
  timing: Readonly<RequestTiming>,
  refusal: Readonly<Refusal>,
): Response {
  deps.recordAudit({
    impId: deps.impId,
    impName: deps.impName,
    secretName: null,
    at: new Date(deps.now()),
    method: request.method,
    host: deps.host,
    path: timing.auditPath,
    status: refusal.status,
    requestBytes: 0,
    responseBytes: 0,
    durationMs: Math.round(performance.now() - timing.started),
    reason: refusal.reason,
    ...(refusal.detail !== null && { detail: refusal.detail }),
  });

  return new Response(`${refusal.message}\n`, { status: refusal.status });
}

// whether a grant covers the request, and no token could be made for it
export function isTokenRefusal(refusal: Readonly<Refused>): boolean {
  return refusal.code === 'BAD_GATEWAY';
}

// answers 502 and audits the refusal of a request whose grant could not get a token
export function refuseToken(
  deps: AdmitDeps,
  request: Request,
  timing: Readonly<RequestTiming>,
  refusal: Readonly<Refused>,
): Response {
  return refuseRequest(deps, request, timing, {
    status: 502,
    message: `impd could not get a GitHub token for ${deps.host}: ${refusal.message}`,
    reason: 'mint-failed',
    detail: refusal.message,
  });
}

function findHostName(value: string | null): string | null {
  if (value === null) {
    return null;
  }

  const lower = value.toLowerCase();

  return lower.endsWith(':443') ? lower.slice(0, -':443'.length) : lower;
}
