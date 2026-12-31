import type {
  AccessGrant,
  CallerAccess,
  ForbiddenReason,
  ImageSource,
  Imp,
  ImpAttributes,
  ImpRef,
  PrincipalId,
  ProcedureMeta,
  Scope,
} from '@impz/api';
import type {
  AnyCall,
  Caller,
  GrantCall,
  HostCall,
  ImageCall,
  Call as ImpCall,
  PartCaller,
} from '../../api/types';
import type { Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { AuditedImpRef } from '../../platform/db/list-visible-rows';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveCredential, LiveGuard } from '../../platform/db/types';
import type { AuditedImp } from './audit/api-audit';
import type { canGiveSecret } from './principal/can-give-secret';
import type { isHostManager } from './principal/is-host-manager';
import type { isImpVisible } from './principal/is-imp-visible';
import type { isOperationVisible } from './principal/is-operation-visible';
import type { requireAllowed } from './principal/require-allowed';
import type { requireNetworkScope } from './require-network-scope';
import type { requireTemplateSource } from './require-template-source';

// A secret a call grants or revokes. `generation` is its current generation, or null when no such
// secret exists, which no grantable entry matches.
interface GrantSecret {
  readonly name: string;
  readonly generation: string | null;
}

// `any` is a call that touches no imp, such as whoami
export type Target =
  | { readonly on: 'any' }

  // host settings, tokens, system info, a host-wide exec
  | { readonly on: 'host' }

  // An existing imp. `becomes` is the imp after an imps.update, and null for any other call.
  // `forksOrMoves` marks a fork's source and a move's imp, which a caller that may grant secrets
  // never touches.
  | {
      readonly on: 'imps';
      readonly imps: readonly ImpAttributes[];
      readonly becomes: ImpAttributes | null;
      readonly forksOrMoves?: true;
    }

  // a new imp, from create or fork; its owner is the caller
  | { readonly on: 'create'; readonly creates: Omit<ImpAttributes, 'id' | 'owner'> }

  // An image call. `name` is the image's name and `sourceImp` the imp an image is made from, if
  // any. `held` marks a call on an image the host already holds, such as a pin, whose `ref` is the
  // held image's ref, or null when none is held.
  | {
      readonly on: 'image';
      readonly name: string;
      readonly ref: string | null;
      readonly sourceImp: ImpAttributes | null;
      readonly held: boolean;
    }
  | {
      readonly on: 'grant';
      readonly imps: readonly ImpAttributes[];
      readonly secret: GrantSecret;
    }

  // A peer's move call. `isAllowedNow` comes from the move's own phase table, and
  // `survivesExpiry` is true for the calls that run on an expired ticket: an `abort`, and a
  // `commit` that already took effect.
  | {
      readonly on: 'move';
      readonly peer: PrincipalId;
      readonly ticketPeer: PrincipalId;
      readonly expiresAt: number;
      readonly isAllowedNow: boolean;
      readonly survivesExpiry: boolean;
    };

export interface AccessRequest {
  readonly principal: Principal;
  readonly scope: Scope;
  readonly target: Target;

  // epoch ms; decide() refuses a principal past expiresAt
  readonly now: number;
}

// `by` is null for a `move` target
export type Decision =
  | { readonly allowed: true; readonly by: AccessGrant | null }
  | {
      readonly allowed: false;
      readonly message: string;
      readonly reason: ForbiddenReason | null;
      readonly closest: AccessGrant | null;
    };

export interface ImpLists {
  readonly listImps: (include?: (imp: ImpRecord) => boolean, builders?: boolean) => Promise<Imp[]>;
  readonly listImpRecords: () => Promise<ImpRecord[]>;
}

export interface CallAccessReaders {
  readonly readImp: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly readSecretGeneration: (name: string) => Promise<string | null>;
  readonly readImage: (name: string) => Promise<{ readonly ref: string } | undefined>;
}

// The image that a caller copies: a template names the imp it was made from, when anyone knows it.
export interface CopiedImage {
  readonly name: string;
  readonly source: ImageSource;
  readonly sourceImpID: string | null;
}

export interface CallAccessRequest {
  readonly procedure: string;
  readonly access: Readonly<CallerAccess> | null;
  readonly input: unknown;

  // only the call of a registered part has it
  readonly onClaimedImp?: 'refused' | 'answers' | 'names no imp';
}

export type ResolvedImps = Readonly<Record<string, ImpRecord>>;

export interface DeclaredCall extends Omit<CallAccessRequest, 'access'> {
  readonly meta: Readonly<ProcedureMeta>;
}

export interface AuditDetail {
  value: string | null;

  // the imp a call made or reached, when its input names none
  imp?: AuditedImp | null;
}

export interface AdmittedCall extends LiveCredential {
  readonly auditDetail: AuditDetail;
  readonly imps: ResolvedImps;
  readonly requireLive: LiveGuard;
  readonly buildWriteTarget: (imp: ImpRecord, reference: string) => ImpTarget;
}

interface CheckedCallRequest extends DeclaredCall {
  readonly principal: Readonly<Principal>;
  readonly resolved: ResolvedImps;
  readonly requireLive: LiveGuard;
  readonly recordImp: HostCall['recordImp'];
  readonly recordDetail: ImageCall['recordDetail'];
}

interface AuditView {
  readonly imp: ImpRecord | undefined;

  // null when the caller may see every row
  readonly isVisible: ((imp: AuditedImpRef) => boolean) | null;
}

export interface CallerOptions {
  readonly listener: 'api' | 'public';
  readonly peer: string | null;

  readonly cookie: boolean;
}

export interface Access {
  readonly findCaller: (request: Request, options: CallerOptions) => Promise<Principal | null>;

  // aborts once a credential behind the principal goes; null when nothing can end it
  readonly readEnd: (principal: Readonly<Principal>) => AbortSignal | null;
  readonly requireLive: (
    principal: Readonly<Principal>,
    queries?: ImpQueries,
  ) => Promise<LiveCredential>;

  // checks the call, runs it when it may, and leaves its audit row
  readonly runCall: <T extends { readonly output: unknown }>(
    call: DeclaredCall & LiveCredential,
    run: (admitted: AdmittedCall) => Promise<T>,
  ) => Promise<T>;
  readonly requireCall: (call: DeclaredCall & LiveCredential) => Promise<ResolvedImps>;
  readonly buildCall: (
    request: CheckedCallRequest,
    common: AnyCall,
  ) => HostCall | ImpCall | GrantCall | ImageCall;
  readonly buildCaller: (caller: Caller) => PartCaller;
  readonly toCallerError: (error: unknown, viewer: LiveCredential) => unknown;

  readonly isHostManager: typeof isHostManager;
  readonly isImpVisible: typeof isImpVisible;
  readonly isOperationVisible: typeof isOperationVisible;

  // the imp that an audit list is about, and which rows of the list the caller may see
  readonly readAuditView: (sight: LiveCredential, name: string | undefined) => Promise<AuditView>;

  readonly requireAllowed: typeof requireAllowed;
  readonly requireNetworkScope: typeof requireNetworkScope;
  readonly requireTemplateSource: typeof requireTemplateSource;
  readonly canGiveSecret: typeof canGiveSecret;
}
