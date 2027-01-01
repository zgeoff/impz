import type {
  AccessGrant,
  CallerAccess,
  ForbiddenReason,
  ImageSource,
  Imp,
  ImpAttributes,
  ImpRef,
  ProcedureMeta,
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
    };

export type Decision =
  | { readonly allowed: true; readonly by: AccessGrant }
  | {
      readonly allowed: false;
      readonly message: string;
      readonly reason: ForbiddenReason | null;
      readonly closest: AccessGrant | null;
    };

export interface ImpLists {
  readonly listImps: (include?: (imp: ImpRecord) => boolean) => Promise<Imp[]>;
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
  readonly onClaimedImp: 'refused' | 'answers' | 'names no imp';

  // a change of an imp that a move hides answers MOVING to a caller who may make it
  readonly isMoveShown?: boolean;

  // false when the call parses its input after this check; it refuses a missing imp itself, so that
  // a wrong input is refused first
  readonly isInputParsed?: boolean;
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

interface CheckedCallRequest extends Omit<DeclaredCall, 'onClaimedImp'> {
  readonly principal: Readonly<Principal>;
  readonly resolved: ResolvedImps;
  readonly requireLive: LiveGuard;
  readonly recordImp: HostCall['recordImp'];
  readonly recordDetail: ImageCall['recordDetail'];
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

  readonly requireAllowed: typeof requireAllowed;
  readonly requireNetworkScope: typeof requireNetworkScope;
  readonly requireTemplateSource: typeof requireTemplateSource;
  readonly canGiveSecret: typeof canGiveSecret;
}
