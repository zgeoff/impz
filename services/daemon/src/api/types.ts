import type {
  AccessGrant,
  ImpAddress,
  ImpAttributes,
  Imp as ImpView,
  PrincipalId,
  publicParts,
} from '@impz/api';
import type { AnswerLimit, ProcedureAccess, PublicPart, PublicProcedure } from '@impz/api/public';
import type { AnySchema, InferSchemaInput } from '@orpc/contract';
import type * as z from 'zod';
import type { Begun } from '../core/events/types';
import type { CheckFit } from '../core/fits/types';
import type { Refused } from '../core/tables/refused';
import type { ImpID, Trx, Wire } from '../core/tables/types';
import type { Check, HostCheck } from '../core/write-imp/ask';
import type { Imp } from '../core/write-imp/imp';
import type { ImpQueries } from '../platform/db/open-database';

export interface PartAccess {
  readonly parts: readonly ApiPart[];
  readonly selection: 'all' | 'inner';
  readonly readCredential: (
    trx: Trx,
    principal: Principal,
    nowMs: number,
  ) => Promise<LiveCredential | Refused>;
}

// what a check of a credential reads its rows with
export type CredentialQueries = Pick<ImpQueries, 'selectFrom'>;

export interface GrantableSecret {
  readonly name: string;
  readonly generation: string;
}

export interface Principal {
  readonly id: PrincipalId;
  readonly kind: 'token' | 'dashboard' | 'ssh' | 'tailnet' | 'oauth' | 'service' | 'host' | 'imp';

  // for messages and the audit log
  readonly display: string;

  // how a lease names its holder; it can differ from `display`, such as a node name in place of a
  // login
  readonly leaseDisplay: string;
  readonly grants: readonly AccessGrant[];

  // empty for oauth and service
  readonly grantable: readonly GrantableSecret[];
  readonly imageRefPrefix: string | null;

  // the ID that proved the identity, for the audit log
  readonly credentialId: string;

  // every token, grant or SSH key ID whose removal ends the principal; an OAuth grant that an imp
  // token approved ends when either goes
  readonly revokedBy: readonly string[];
  readonly expiresAt: number | null;

  // The ID in `revokedBy` that names neither a token nor an SSH key, such as a dashboard session's
  // or an OAuth grant's. The way in that knows the credential answers whether it still holds, when a
  // write asks again in its transaction, which `queries` reads.
  readonly ownCredential?: {
    readonly id: string;
    readonly readLive: (queries: CredentialQueries) => Promise<boolean>;
  };

  // set for an `imp` principal; a `self` grant reads it
  readonly impId: string | null;

  // false for a tagged tailnet node with no stable ID: a later node can take its name, so the imps
  // it creates have no owner
  readonly canOwn: boolean;
}

// A principal whose credential was found live, as its rows hold it at `nowMs`.
export interface LiveCredential {
  readonly principal: Principal;
  readonly nowMs: number;
}

// Checks that the credential behind a call is still live, with the queries it is given, and
// returns the principal as its rows hold it now, or the refusal. A service runs it first in the
// transaction of its write; a call from impd itself passes none.
export type LiveGuard = (queries?: ImpQueries) => Promise<LiveCredential | Refused>;

export interface Caller {
  readonly principal: Principal;
  readonly ended: AbortSignal;
}

// What a caller wants of an imp. `copy` is a fork or a move of it, which asks for more than
// `manage`: the secrets that the caller may grant must not leave with the copy.
export type ImpNeed = 'read' | 'exec' | 'manage' | 'copy';

// Only a checked call or a caller view carries decisions. An in-process request still
// goes through the credential check before a handler can use them.
export interface PartCaller extends Caller {
  readonly access: {
    readonly decideImp: (target: ImpAttributes, need: ImpNeed, nowMs: number) => Refused | null;
    readonly canSee: (
      target: ImpAttributes & { readonly isHidden: boolean },
      nowMs: number,
    ) => boolean;
    readonly isHostReader: (nowMs: number) => boolean;
    readonly isHostManager: (nowMs: number) => boolean;
  };
}

export interface RequestFacts {
  readonly authenticated?: Caller;
  readonly listener: 'api' | 'public';
  readonly path: string;

  // what the Host header names, in lower case and with no port; null when it names none
  readonly host: string | null;

  // true for a header of any scheme, so a way in can tell a malformed one from none
  readonly hasAuthorization: boolean;
  readonly bearer: string | null;
  readonly sessionCookies: readonly string[];
  readonly takesCookies: boolean;
  readonly isSameOrigin: boolean;

  // Also true for a client that is no browser, and for an address that the user typed.
  readonly isAmbientOrigin: boolean;
  readonly isSecure: boolean;
  readonly peerAddress: string;
  readonly inProcess: Caller | null;
}

interface RouteDetails {
  readonly path: string;
  readonly on: readonly RequestFacts['listener'][];
  readonly answersWithin: AnswerLimit;
  readonly takesCookies?: true;
}

interface HttpRouteDetails extends RouteDetails {
  // Settles when the work behind an answer ends, which neither a dropped stream nor an aborted
  // request hastens. The public listener holds the request's place until then; null holds it until
  // the answer is sent.
  readonly readWorkEnd?: (response: Response) => Promise<void> | null;
}

export type HttpRoute = HttpRouteDetails &
  (
    | {
        readonly requiresCaller?: never;
        readonly handle: (request: Request, from: RequestFacts) => Promise<Response>;
      }
    | {
        // A request without a credential gets a 401, and never reaches the handler.
        readonly requiresCaller: true;
        readonly handle: (request: Request, caller: Caller) => Promise<Response>;
      }
  );

export interface RouteSocket {
  readonly messages: AsyncIterable<string | Uint8Array>;
  readonly send: (message: string | Uint8Array) => Promise<void>;
  readonly close: (code: number, reason: string) => void;
}

export interface FrameSession {
  readonly receive: (frame: string | Uint8Array) => void;
  readonly close: () => void;
  readonly drain?: () => void;
}

export interface SocketPeer {
  readonly sendText: (text: string) => void;
  readonly sendBinary: (data: Uint8Array) => boolean;
  readonly close: (code?: number, reason?: string) => void;
  readonly readBufferedAmount: () => number;
}

export interface UpgradeRoute extends RouteDetails {
  readonly upgrade: (
    request: Request,
    from: RequestFacts,
    findCaller: () => Promise<Caller | null>,
  ) => Promise<((peer: SocketPeer) => FrameSession | null) | null>;
  readonly disconnect: () => void;
}

export type SocketRoute = RouteDetails &
  (
    | {
        readonly requiresCaller?: never;
        readonly accept: (
          socket: RouteSocket,
          request: Request,
          from: RequestFacts,
        ) => Promise<void>;
      }
    | {
        readonly requiresCaller: true;
        readonly accept: (
          socket: Pick<RouteSocket, 'send' | 'close'>,
          caller: Caller,
        ) => FrameSession | null;
      }
  );

export type Route = HttpRoute | SocketRoute | UpgradeRoute;

export interface OpenCall {
  readonly from: RequestFacts;
  readonly signal: AbortSignal;
  readonly setCookie: (cookie: string) => void;
}

export interface Changed<T> {
  readonly operationID: string | null;
  readonly state: 'running' | 'parked' | 'succeeded' | 'failed' | 'cancelled';
  readonly result: T | null;
  readonly error: Pick<Refused, 'code' | 'message'> | null;
}

export interface AnyCall {
  readonly caller: PartCaller;
  readonly holder: string;
  readonly signal: AbortSignal;
  readonly showImp: (id: ImpID) => Promise<ImpView>;

  // Answers a change, and waits for its end for as long as the input's `waitSeconds` says.
  readonly answer: <T, Result>(
    begun: Begun<T> | Refused,
    show: (value: T) => Promise<Result | Refused>,
  ) => Promise<Changed<Result> | Refused>;
}

export interface Call extends AnyCall {
  readonly impID: ImpID;
  readonly imp: Pick<Imp, 'id' | 'name' | 'project'>;
  readonly by: Check;

  // names another imp in the call's audit row, such as one that the call made
  readonly recordImp: (imp: Pick<ImpAttributes, 'id' | 'name' | 'project'>) => void;
}

export interface SecretRef {
  readonly name: string;
  readonly generation: string;
}

interface ImageAsk {
  readonly does: 'add' | 'pin';
  readonly name: string;
  readonly ref: string | null;
}

export interface GrantCall extends Call {
  readonly byGrant: {
    readonly imp: Check;
    readonly secret: (secret: SecretRef) => Check;
  };
}

export interface HostCall extends AnyCall {
  readonly by: HostCheck;
  readonly readCaller: () => Promise<{ readonly caller: PartCaller; readonly nowMs: number }>;

  // names the imp the call reached in its audit row, since its input names none
  readonly recordImp: (imp: Pick<ImpAttributes, 'id' | 'name' | 'project'>) => void;

  // says in the call's audit row what the call reached
  readonly recordDetail: (detail: string) => void;
}

export interface ImageCall extends AnyCall {
  readonly by: (
    trx: Trx,
    ask: ImageAsk,
    held: { readonly ref: string } | null,
  ) => Promise<Refused | null>;

  // says in the call's audit row what the call reached
  readonly recordDetail: (detail: string) => void;
}

type CallFor<Access extends ProcedureAccess> = Access['on'] extends 'none'
  ? OpenCall
  : Access['on'] extends 'imp'
    ? Call
    : Access['on'] extends 'grant'
      ? GrantCall
      : Access['on'] extends 'image'
        ? ImageCall
        : HostCall;

type AnswerFor<Node extends PublicProcedure> = Node['output'] extends z.ZodType
  ? z.output<Node['output']>
  : Node['output'] extends AnySchema
    ? InferSchemaInput<Node['output']>
    : ImpView;

type HandlerTree<Tree> = {
  readonly [Name in keyof Tree]: Tree[Name] extends PublicProcedure
    ? (
        input: z.output<Tree[Name]['input']>,
        call: CallFor<Tree[Name]['rules']['access']>,
      ) => Promise<AnswerFor<Tree[Name]> | Refused>
    : HandlerTree<Tree[Name]>;
};

export type Handlers<
  Name extends keyof Declarations,
  Declarations extends Readonly<Record<string, PublicPart>> = typeof publicParts,
> = Declarations[Name] extends { readonly procedures: infer Tree } ? HandlerTree<Tree> : never;

export type ShowRefusal = (
  refused: Refused,
  caller: PartCaller,
) => Promise<Omit<Refused, 'data'> & { readonly data?: Wire }>;

export interface ImpFieldSnapshot {
  readonly id: string;
  readonly state: ImpView['state'];
  readonly vmID: string | null;
  readonly wakeCount: number;

  // up to now
  readonly awakeMs: number;
  readonly sleptAt: Date | null;
  readonly sleepVMID: string | null | undefined;
}

export interface Gauge {
  readonly metric: string;
  readonly value: number;
  readonly labels: Readonly<Record<string, string>>;
}

// the caller and the moment that decide what a view shows
export interface Sight {
  readonly caller: PartCaller;
  readonly nowMs: number;
}

export interface ApiPart {
  readonly readHostInfo?: () => Promise<Wire | undefined>;

  // what the part measures now, from memory: the same metrics at each call, and no part gives a
  // metric that another one gives
  readonly listGauges?: () => readonly Gauge[];

  // the section of host info that readHostInfo answers, when it isn't the part's name
  readonly hostSection?: string;
  readonly flags?: Readonly<Record<string, boolean>>;
  readonly listWarnings?: () => readonly { readonly code: string; readonly message: string }[];
  readonly isReady?: () => boolean;

  // the URLs of the imp that the part serves or publishes now
  readonly listAddresses?: (
    imp: Pick<Imp, 'id' | 'name' | 'project' | 'slot' | 'servicePorts'>,
  ) => Promise<readonly ImpAddress[]>;

  // why a running imp doesn't sleep
  readonly explainAwake?: (
    imp: Pick<Imp, 'id' | 'state' | 'vmID'>,
  ) => Promise<{ readonly because: string; readonly message: string } | null>;

  // The view of an imp as the caller sees it now, for every part's `call.showImp`. Only the part that
  // builds the views has it.
  readonly showImp?: (
    imp: Pick<Imp, 'id' | 'name' | 'project'>,
    sight: Sight,
  ) => Promise<ImpView | Refused>;

  // one more reason why a create would be refused
  readonly checkFit?: CheckFit;
  readonly routes?: readonly Route[];
  readonly name: string;
  readonly procedures?: object;
  readonly hookCodes?: PublicPart['hookCodes'];
  readonly claimCodes?: readonly string[];
  readonly refusals?: Readonly<Record<string, ShowRefusal>>;
  readonly impFields?: { readonly names: readonly string[] } & (
    | {
        readonly present?: never;
        readonly readEvent?: (
          ids: readonly ImpID[],
        ) => Promise<ReadonlyMap<ImpID, Readonly<Record<string, Wire>>>>;
        readonly read: (
          imps: readonly Imp[],
          caller: PartCaller,
        ) => Promise<ReadonlyMap<ImpID, Readonly<Record<string, Wire>>>>;
      }
    | {
        readonly present: (imp: ImpFieldSnapshot) => Partial<ImpView> | Promise<Partial<ImpView>>;
        readonly read?: never;
        readonly readEvent?: never;
      }
  );
}

// where a build reports its Dockerfile steps and the lines they print
export interface BuildOutput {
  readonly emitLog: (line: string) => void;
  readonly setStep: (step: string) => void;
}

export interface PairedProcedure {
  readonly path: string;
  readonly declaration: PublicProcedure;
  readonly handle: (
    input: unknown,
    call: OpenCall | HostCall | Call | ImageCall | GrantCall,
  ) => Promise<unknown>;
}

export interface ProcedureRegistry {
  readonly tailored: ReadonlySet<string>;
  readonly procedures: readonly PairedProcedure[];
  readonly refusals: ReadonlyMap<string, ShowRefusal>;
}
