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
  LiveCredential,
  PartAccess,
  PartCaller,
  Principal,
  RequestFacts,
} from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import type { Imp as StoredImp } from '../../core/write-imp/imp';
import type { AuditedImp } from './audit/api-audit';

export interface CredentialReads {
  readonly readCredential: PartAccess['readCredential'];
  readonly now: () => number;
}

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

  // An image call, by the image's name. `held` marks a call on an image the host already holds, such
  // as a pin, whose `ref` is the held image's ref, or null when none is held.
  | {
      readonly on: 'image';
      readonly name: string;
      readonly ref: string | null;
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

// what access reads of an imp that is here
export interface CheckedImp extends ImpAttributes {
  readonly claim: StoredImp['claim'];
}

export type ReadSourceImp = (id: string) => Promise<CheckedImp | null>;

export interface ImpLists {
  readonly listImps: (which: 'shown') => Promise<readonly CheckedImp[]>;

  // the views of the shown imps that pass
  readonly readViews: (
    include: (imp: Readonly<ImpAttributes>) => boolean,
  ) => Promise<Imp[] | Refused>;
}

export interface CallAccessReaders {
  readonly readImp: (ref: Readonly<ImpRef>) => Promise<CheckedImp | null>;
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
}

export type ResolvedImps = Readonly<Record<string, CheckedImp>>;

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
  readonly readLive: ReadLive;
}

// The caller as its rows hold it now, or the refusal of a credential that has ended.
type ReadLive = () => Promise<LiveCredential | Refused>;

export interface CheckedCallRequest extends Omit<DeclaredCall, 'onClaimedImp'> {
  readonly principal: Readonly<Principal>;
  readonly resolved: ResolvedImps;
  readonly readLive: ReadLive;
  readonly recordImp: HostCall['recordImp'];
  readonly recordDetail: ImageCall['recordDetail'];

  // what a handler's read of its caller throws
  readonly toError: (refused: Refused) => Error;
}

export interface Access {
  readonly findCaller: (request: RequestFacts) => Promise<Principal | null>;

  // aborts once a credential behind the principal goes; null when nothing can end it
  readonly readEnd: (principal: Readonly<Principal>) => AbortSignal | null;
  readonly readLive: (principal: Readonly<Principal>) => Promise<LiveCredential | Refused>;

  // checks the call, runs it when it may, and leaves its audit row
  readonly runCall: <T>(
    call: DeclaredCall & LiveCredential,
    run: (admitted: AdmittedCall) => Promise<T>,
  ) => Promise<T | Refused>;
  readonly readCall: (call: DeclaredCall & LiveCredential) => Promise<ResolvedImps | Refused>;
  readonly buildCall: (
    request: CheckedCallRequest,
    common: AnyCall,
  ) => HostCall | ImpCall | GrantCall | ImageCall;
  readonly buildCaller: (caller: Caller) => PartCaller;
}
