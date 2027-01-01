import type { AnswerLimit } from '@impz/api/public';
import type { Swept } from '@impz/daemon/host/core/disk-driver';
import type { CheckFit } from '@impz/daemon/host/core/fits';
import type { Imp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { ImpID, Json, Wire } from '@impz/daemon/host/core/types';
import type { Caller } from '../services/types';

// what a way in may read of a request; the API server fills it, and a client can set none of it
export interface RequestFacts {
  readonly listener: 'api' | 'public';
  readonly path: string;

  // what the Host header names, in lower case and with no port; null when it names none
  readonly host: string | null;

  // true for a header of any scheme, so a way in can tell a malformed one from none
  readonly hasAuthorization: boolean;
  readonly bearer: string | null;

  // each one of that name: a browser may send two
  readonly sessionCookies: readonly string[];

  // false for a path that no browser page calls
  readonly takesCookies: boolean;
  readonly isSameOrigin: boolean;

  // Also true for a client that is no browser, and for an address that the user typed.
  readonly isAmbientOrigin: boolean;

  // The browser's side of the request is HTTPS, so a cookie set on the answer may be Secure. A client
  // can claim it, so it decides nothing else.
  readonly isSecure: boolean;
  readonly peerAddress: string;

  // Set for a call that impd makes for a caller, as the MCP server does. It then is the caller, and
  // no way in is asked.
  readonly inProcess: Caller | null;
}

interface AnyRoute {
  // '/mcp', or '/auth/*' for all below it
  readonly path: string;

  // which of the server's two listeners answers it
  readonly on: readonly RequestFacts['listener'][];
  readonly answersWithin: AnswerLimit;

  // a page of the dashboard calls it, so its session counts; left out means no
  readonly takesCookies?: true;
}

// plain HTTP, for what no procedure can be: a redirect, a file, somebody else's protocol
export interface HttpRoute extends AnyRoute {
  readonly handle: (request: Request, from: RequestFacts) => Promise<Response>;

  // Settles when the work behind an answer ends, which can be after the client left. The public
  // listener keeps the request's place until then; left out or null, until the answer is sent.
  readonly readWorkEnd?: (response: Response) => Promise<void> | null;
}

// One WebSocket. The server gives a real one, or one end of a pair for a call inside impd.
export interface RouteSocket {
  // in order; ends when the other side has closed
  readonly messages: AsyncIterable<string | Uint8Array>;

  // waits while the other side has more than 1 MiB unread
  readonly send: (message: string | Uint8Array) => Promise<void>;
  readonly close: (code: number, reason: string) => void;
}

export interface SocketRoute extends AnyRoute {
  readonly accept: (socket: RouteSocket, request: Request, from: RequestFacts) => Promise<void>;
}

export type Route = HttpRoute | SocketRoute;

// writes a refusal of its own again for one caller, such as with the names that this one may see
export type ShowRefusal = (
  refused: Refused,
  caller: Caller,
) => Promise<Omit<Refused, 'data'> & { readonly data?: Wire }>;

export interface ImpFields {
  // the names that this part declares in public.ts; start-up compares the two
  readonly names: readonly string[];

  // for many imps at once; one that isn't in the answer has none of the fields
  readonly read: (
    imps: readonly Imp[],
    caller: Caller,
  ) => Promise<ReadonlyMap<ImpID, Readonly<Record<string, Wire>>>>;
}

export interface ImpAddress {
  readonly kind: 'local' | 'https' | 'public' | 'tailnet' | 'tailnet-name';
  readonly url: string;

  // the service that it leads to; null for the imp's own port
  readonly service: string | null;
}

export interface AwakeBecause {
  readonly because: string;
  readonly message: string;
}

// A fault that stays until somebody acts. The code never changes, and the message says how to end it.
export interface Warning {
  readonly code: string;
  readonly message: string;
}

export interface CleanUp {
  readonly removesUnknown: boolean;
  readonly removesSecretFiles: boolean;
  readonly isDryRun: boolean;
}

export interface Gauge {
  readonly metric: string;
  readonly value: number;
  readonly labels: Readonly<Record<string, string>>;
}

// What one part adds to an answer that many parts give. The part that answers reads these from every
// part of the list, so nobody joins them by hand, and neither side names the other.
export interface SharedAnswers {
  readonly name: string;

  // on the view of an imp
  readonly impFields?: ImpFields;

  // in imps.url and imps.explain
  readonly listAddresses?: (imp: Imp) => Promise<readonly ImpAddress[]>;
  readonly explainAwake?: (imp: Imp) => Promise<AwakeBecause | null>;

  // under the part's name in system.info; never the name of an imp
  readonly readHostInfo?: () => Promise<Json>;

  // from memory, at once, for the health answer
  readonly listWarnings?: () => readonly Warning[];

  // false while impd still makes what callers need at once; left out means yes
  readonly isReady?: () => boolean;

  // what is switched on or set, for system.features
  readonly flags?: Readonly<Record<string, boolean>>;

  // one more reason why a create would be refused
  readonly checkFit?: CheckFit;

  // the part's own leftovers, for system.gc
  readonly cleanUp?: (request: CleanUp) => Promise<Swept>;
  readonly listGauges?: () => readonly Gauge[];
}

// what the API server reads from each part of the list, beside the core's Feature
interface HookCodes {
  readonly start?: readonly string[];
  readonly stop?: readonly string[];
}

export interface ApiPart extends SharedAnswers {
  // its share of the contract
  readonly procedures?: object;
  readonly routes?: readonly Route[];
  readonly refusals?: Readonly<Record<string, ShowRefusal>>;

  // what its own beforeStart and beforeStop may refuse with, for every call that starts or stops
  readonly hookCodes?: HookCodes;
  readonly claimCodes?: readonly string[];
}
