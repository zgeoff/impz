import type { CallerAccess, Imp, ImpRef, ProcedureMeta } from '@impz/api';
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
import type { ImageRecord } from '../../platform/db/image-record';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { AuditedImpRef } from '../../platform/db/list-visible-rows';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveCredential, LiveGuard } from '../../platform/db/types';
import type { AuditedImp } from './audit/api-audit';
import type { findForkAuthority } from './principal/find-fork-authority';
import type { findGrantAuthority } from './principal/find-grant-authority';
import type { isHostManager } from './principal/is-host-manager';
import type { isImpVisible } from './principal/is-imp-visible';
import type { isOperationVisible } from './principal/is-operation-visible';
import type { requireAllowed } from './principal/require-allowed';
import type { requireNetworkScope } from './require-network-scope';
import type { requireTemplateSource } from './require-template-source';

export interface ImpLists {
  readonly listImps: (include?: (imp: ImpRecord) => boolean, builders?: boolean) => Promise<Imp[]>;
  readonly listImpRecords: () => Promise<ImpRecord[]>;
}

export interface CallAccessReaders {
  readonly readImp: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly readSecretGeneration: (name: string) => Promise<string | null>;
  readonly readImage: (name: string) => Promise<Pick<ImageRecord, 'ref'> | undefined>;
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
}

interface RecordedCall extends Pick<CallAccessRequest, 'procedure' | 'input'> {
  readonly principal: Readonly<Principal>;
  readonly imps: ResolvedImps;
  readonly startedAt: number;
  readonly detail: string | null;
}

interface AuditView {
  readonly imp: ImpRecord | undefined;

  // null when the caller may see every row
  readonly isVisible: ((imp: AuditedImpRef) => boolean) | null;
}

export interface CallerOptions {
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
  readonly recordCall: (call: RecordedCall, failure: unknown) => void;
  readonly toCallerError: (error: unknown, viewer: LiveCredential) => unknown;

  readonly isHostManager: typeof isHostManager;
  readonly isImpVisible: typeof isImpVisible;
  readonly isOperationVisible: typeof isOperationVisible;
  readonly readImpSight: (sight: LiveCredential) => Promise<(impID: string) => boolean>;

  // the imp that an audit list is about, and which rows of the list the caller may see
  readonly readAuditView: (sight: LiveCredential, name: string | undefined) => Promise<AuditView>;

  readonly requireAllowed: typeof requireAllowed;
  readonly requireNetworkScope: typeof requireNetworkScope;
  readonly requireTemplateSource: typeof requireTemplateSource;
  readonly findForkAuthority: typeof findForkAuthority;
  readonly findGrantAuthority: typeof findGrantAuthority;
}
