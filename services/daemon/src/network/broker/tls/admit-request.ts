import type { AuditRefusal } from '@impz/api';
import type { NewAuditEntry } from '../../../platform/db/write-audit-entry';
import { isRequestInFilter } from '../../../platform/secrets/is-request-in-filter';
import type {
  Credential,
  MintRefusal,
  OutgoingRequest,
} from '../../../services/secrets-and-grants/credentials/types';

export function isMintRefusal(found: Credential | MintRefusal | null): found is MintRefusal {
  return found !== null && 'mintFailed' in found;
}

export interface AdmitDeps {
  readonly impId: string;
  readonly impName: string;
  readonly host: string;

  // a github-app grant outside its filter answers with no token and no mint, so a request the
  // filter refuses never causes one
  readonly findCredential: (
    impId: string,
    host: string,
    request: Readonly<Omit<OutgoingRequest, 'host'>>,
  ) => Promise<Credential | MintRefusal | null>;
  readonly recordAudit: (entry: NewAuditEntry) => void;
  readonly now: () => number;
}

export type Admission =
  | { readonly kind: 'refused'; readonly response: Response }
  | {
      readonly kind: 'admitted';
      readonly credential: Credential;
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

  if (isMintRefusal(credential)) {
    return {
      kind: 'refused',
      response: refuseMint(deps, request, { started, auditPath }, credential),
    };
  }

  if (
    credential.filter !== null &&
    !isRequestInFilter(credential.filter, request.method, url.pathname)
  ) {
    return refuse(
      403,
      `the grant for ${deps.host} does not cover ${request.method} ${url.pathname}`,
      'outside-filter',
    );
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

// answers 502 and audits the refusal of a request whose grant could not get a token
export function refuseMint(
  deps: AdmitDeps,
  request: Request,
  timing: Readonly<RequestTiming>,
  refusal: Readonly<MintRefusal>,
): Response {
  const cause = describeMintFailure(refusal.mintFailed);

  return refuseRequest(deps, request, timing, {
    status: 502,
    message: `impd could not get a GitHub token for ${deps.host}: ${cause}`,
    reason: 'mint-failed',
    detail: cause,
  });
}

function findHostName(value: string | null): string | null {
  if (value === null) {
    return null;
  }

  const lower = value.toLowerCase();

  return lower.endsWith(':443') ? lower.slice(0, -':443'.length) : lower;
}

function describeMintFailure(failure: Readonly<MintRefusal['mintFailed']>): string {
  return failure.status === null
    ? failure.message
    : `HTTP ${String(failure.status)}: ${failure.message}`;
}
