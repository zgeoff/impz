import type { Duplex } from 'node:stream';
import type { EgressMode, EgressPolicy, ImpAttributes } from '@impz/api';
import type { UpstreamSocket } from '@impz/shared/sockets/types';
import type { Refused } from '../../core/tables/refused';
import type { Log } from '../../core/tables/types';

export interface GuestLog extends Log {
  readonly debug: Log['info'];
}

// runs `fire` once after the time, and returns the call that cancels it
export type StartTimer = (fire: () => void, durationMs: number) => () => void;

export type StartLabelledTimer = (
  label: string,
  run: () => Promise<void>,
  durationMs: number,
) => () => void;

// what the broker reads of the open lease that a guest's traffic comes from
export interface GuestLease {
  readonly leaseId: string;
  readonly impId: string;
  readonly outsideIp: string;
}

// 'open' leases only. A socket that has closed gives no address, which finds no lease.
export type FindLease = (
  by: { readonly outsideIp: string | undefined } | { readonly leaseId: string },
) => GuestLease | null;

// how the broker reaches the agent of a guest
export interface GuestDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}

// what an audit row records of an imp, beside its name
export type AuditedImpFields = Readonly<Pick<ImpAttributes, 'project' | 'owner' | 'labels'>>;

// one request of a guest, on its way out
export interface OutgoingRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
}

// The credential for one request, ready to send. Hand the same object back to rejectCredential.
export interface Completed {
  // the name of the secret, for the audit
  readonly secret: string;

  // to set on the request, in place of what the guest sent under these names
  readonly headers: Readonly<Record<string, string>>;

  // where to send it, which may differ from the host that the guest asked for
  readonly origin: string;

  // the far side also wants proof of which imp asks
  readonly wantsIdentity: boolean;

  // the grant limits methods or paths, so the request may name no other method in a header
  readonly isFiltered: boolean;
}

// the owner of every secret, which answers each request with a finished credential
export interface BrokerSecrets {
  // Null when no grant serves the host. Refuses with FORBIDDEN when the grant's filter leaves the
  // request out, and with BAD_GATEWAY when there is no token to send.
  readonly readCredential: (
    impID: string,
    request: Readonly<OutgoingRequest>,
  ) => Promise<Completed | Refused | null>;

  // the far side said 401: whether the request may go once more with a new credential
  readonly rejectCredential: (credential: Completed) => Promise<boolean>;

  // the names of the variables that a guest's programs get for its grants; null when it has none
  readonly listVariables: (impID: string) => Promise<readonly string[] | null>;
  readonly isGranted: (impID: string, host: string) => Promise<boolean>;

  // each host that a live grant of any imp serves
  readonly listGrantedHosts: () => Promise<
    readonly { readonly impID: string; readonly host: string }[]
  >;
  readonly followGrants: (listener: () => Promise<void>) => () => void;
}

// what a plain tunnel through the broker may reach
export interface TunnelRules {
  readonly isTunnelAllowed: (policy: EgressPolicy, host: string) => boolean;

  // The address to dial for a host. It refuses an address that no tunnel may reach, and throws when
  // the host's name can't be looked up.
  readonly resolveTunnelTarget: (host: string, mode: EgressMode) => Promise<string | Refused>;
}

export type OpenUpstreamSocket = (
  target: string,
  protocols: readonly string[],
  headers: Headers,
  options: Readonly<{ timeoutMs: number; ca?: readonly string[] }>,
) => Promise<UpstreamSocket>;
