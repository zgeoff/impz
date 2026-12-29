import type { ImpAttributes, Imp as ImpView, publicParts } from '@impz/api';
import type { AnswerLimit, ProcedureAccess, PublicPart, PublicProcedure } from '@impz/api/public';
import type * as z from 'zod';
import type { Refused } from '../core/tables/refused';
import type { ImpID, Trx, Wire } from '../core/tables/types';
import type { Check, HostCheck } from '../core/write-imp/ask';
import type { Imp } from '../core/write-imp/imp';
import type { LiveCredential } from '../platform/db/types';

export interface PartAccess {
  readonly parts: readonly ApiPart[];
  readonly selection: 'all' | 'inner';
  readonly readViewImps: (ids: readonly string[]) => Promise<readonly Imp[]>;
  readonly readCredential: (
    trx: Trx,
    principal: LiveCredential['principal'],
    nowMs: number,
  ) => Promise<LiveCredential>;
}

export interface Caller {
  readonly principal: LiveCredential['principal'];
  readonly ended: AbortSignal;
}

// Only a checked call or a caller view carries decisions. An in-process request still
// goes through the credential check before a handler can use them.
export interface PartCaller extends Caller {
  readonly access: {
    readonly decideImp: (
      target: ImpAttributes,
      scope: 'read' | 'exec',
      nowMs: number,
    ) => Refused | null;
    readonly canSee: (
      target: ImpAttributes & { readonly isHidden: boolean },
      nowMs: number,
    ) => boolean;
    readonly isHostManager: (nowMs: number) => boolean;
  };
}

export interface RequestFacts {
  readonly authenticated?: SocketCaller;
  readonly listener: 'api' | 'public';
  readonly bearer: string | null;
  readonly sessionCookies: readonly string[];
  readonly takesCookies: boolean;
  readonly isSameOrigin: boolean;
  readonly peerAddress: string;
  readonly inProcess: Caller | null;
}

interface RouteDetails {
  readonly path: string;
  readonly on: readonly RequestFacts['listener'][];
  readonly answersWithin: AnswerLimit;
  readonly takesCookies?: true;
}

export interface HttpRoute extends RouteDetails {
  readonly handle: (request: Request, from: RequestFacts) => Promise<Response>;
}

export interface RouteSocket {
  readonly messages: AsyncIterable<string | Uint8Array>;
  readonly send: (message: string | Uint8Array) => Promise<void>;
  readonly close: (code: number, reason: string) => void;
}

export interface SocketCaller extends Caller {
  readonly openTunnel: (signal: AbortSignal) => Omit<TunnelBackend, 'owner'>;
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
          caller: SocketCaller,
        ) => FrameSession | null;
      }
  );

export type Route = HttpRoute | SocketRoute | UpgradeRoute;

export interface OpenCall {
  readonly from: RequestFacts;
  readonly signal: AbortSignal;
  readonly setCookie: (cookie: string) => void;
}

export interface Begun<T> {
  readonly operationID: string | null;
  readonly ended: Promise<T | Refused>;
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
  readonly answer: <T, Result>(
    begun: Begun<T> | Refused,
    show: (value: T) => Promise<Result>,
  ) => Promise<Changed<Result> | Refused>;
}

export interface Call extends AnyCall {
  readonly impID: ImpID;
  readonly imp: Pick<Imp, 'id' | 'name' | 'project'>;
  readonly by: Check;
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
}

export interface ImageCall extends AnyCall {
  readonly by: (
    trx: Trx,
    ask: ImageAsk,
    held: { readonly ref: string } | null,
  ) => Promise<Refused | null>;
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
}

export interface ApiPart {
  readonly readHostInfo?: () => Promise<Wire | undefined>;
  readonly flags?: Readonly<Record<string, boolean>>;
  readonly listWarnings?: () => readonly { readonly code: string; readonly message: string }[];
  readonly isReady?: () => boolean;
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
        readonly present: (imp: ImpFieldSnapshot) => Partial<ImpView>;
        readonly read?: never;
        readonly readEvent?: never;
      }
  );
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

export interface TunnelStream {
  readonly write: (data: Uint8Array) => void;
  readonly drained: () => Promise<void>;
  readonly end: () => void;
  readonly events: () => AsyncGenerator<
    { readonly type: 'data'; readonly data: Uint8Array } | { readonly type: 'eof' },
    void,
    undefined
  >;
  readonly close: () => void;
}

export interface TunnelListener {
  readonly path: string | null;
  readonly port: number | null;
  readonly id: string;
  readonly connections: () => AsyncGenerator<number, void, undefined>;
  readonly close: () => void;
}

export type TunnelListenSpec =
  | { readonly network: 'tcp'; readonly port: number }
  | { readonly network: 'unix'; readonly path: string | null };

export interface TunnelDialTarget {
  readonly network: 'tcp';
  readonly address: string;
}

export interface TunnelBackend {
  readonly recordRefusal: (procedure: string, reference: string, error: unknown) => void;
  readonly readImpId: (reference: string) => Promise<string>;
  readonly openDial: (impId: string, target: TunnelDialTarget) => Promise<TunnelStream>;
  readonly openListener: (impId: string, spec: TunnelListenSpec) => Promise<TunnelListener>;
  readonly openAccept: (
    impId: string,
    listener: string,
    connection: number,
  ) => Promise<TunnelStream>;
  readonly owner: string | null;
}

export type TunnelAccess = (caller: Caller, signal: AbortSignal) => Omit<TunnelBackend, 'owner'>;
