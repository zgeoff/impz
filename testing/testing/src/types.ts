import type { Duplex } from 'node:stream';
import type { ImpClient } from '@impz/client';

export interface TestImpdOptions {
  // impd settings, as the IMP_* variables impd reads at start
  readonly env?: Readonly<Record<string, string>>;
  readonly onLog?: (message: string) => void;

  // the version that system.info and system.features report, so a client's outdated-impd branch runs
  readonly version?: string;

  // merged into the features that system.features reports
  readonly features?: Readonly<Record<string, boolean>>;

  // the guest that every imp gets when it is created
  readonly guest?: TestGuestOptions;

  // what system.info reports for egress enforcement; impd's own answer when left out
  readonly isEgressEnforced?: boolean;
}

export interface TestGuestOptions {
  // runs each exec, and the program of each session; with none, an exec fails
  readonly exec?: TestExecHandler;

  // plays the servers in the imp; with none, a connection to any port or socket is refused
  readonly dial?: TestDialHandler;
}

// a connection to a server in the imp, by its port on the imp's loopback or by its Unix socket
export interface TestDial {
  readonly imp: string;
  readonly port: number | null;
  readonly path: string | null;
}

// Gives the server's side of the connection. An error it throws refuses the connection.
export type TestDialHandler = (dial: TestDial) => Duplex | Promise<Duplex>;

export interface TestExecSize {
  readonly cols: number;
  readonly rows: number;
}

export interface TestExec {
  readonly imp: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string | null;
  readonly user: string | null;

  // the name of the session it runs in, null for an exec that names none
  readonly session: string | null;
  readonly tty: boolean;

  // the terminal's size at the start, null without a tty
  readonly size: TestExecSize | null;
  readonly onResize: (listener: (size: TestExecSize) => void) => void;
  readonly dropSysAdmin: boolean;

  // the grace a real agent applies: at most 60 s, and null with none or with a tty
  readonly killGraceMs: number | null;

  // what the client sends, ending at its EOF; a terminal's ends only with the connection
  readonly stdin: ReadableStream<Uint8Array>;
  readonly stdout: TestExecOutput;

  // the same output as stdout with a tty
  readonly stderr: TestExecOutput;

  // each signal the client sends; the handler decides what it does
  readonly onSignal: (listener: (signal: number) => void) => void;

  // aborts when the client's connection ends, the imp sleeps or goes, or impd stops; in a session,
  // it aborts when the session is killed or its imp boots again or goes, and never for a sleep
  readonly closed: AbortSignal;

  // ends the guest's connection with no exit, as a guest that dies mid-command does
  readonly drop: () => void;
}

export interface TestExecOutput {
  readonly write: (chunk: string | Uint8Array) => void;
}

// signal is the number that killed the process, and 0 or left out when none did; a signal sends the
// exit code 128 + signal, whatever code says
export interface TestExit {
  readonly code: number;
  readonly signal?: number;
}

export type TestExecHandler = (run: TestExec) => TestExit | Promise<TestExit>;

// an oRPC defined error, as impd answers a refused call
export interface DefinedFault {
  readonly code: string;
  readonly status: number;
  readonly message?: string;
  readonly data?: unknown;
}

// a raw answer that is no oRPC error, or an oRPC error with `defined: false`
export interface RawFault {
  readonly status: number;
  readonly body: unknown;
}

export interface FailOptions {
  // how many calls the fault answers before it goes away; every call when left out
  readonly times?: number;

  // narrows the fault to the calls whose decoded input it accepts
  readonly when?: (input: unknown) => boolean;
}

export interface FaultHandle {
  readonly clear: () => void;
}

// the error frame that impd sends on an exec WebSocket
export interface ExecRefusal {
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

export interface RecordedCall {
  readonly procedure: string;
  readonly input: unknown;

  // the Authorization header as the client sent it, such as `Bearer <token>`
  readonly authorization: string | null;
}

// an HTTP request or a WebSocket upgrade that reached the proxy
export interface RecordedRequest {
  readonly method: string;

  // the URL's path, with no query
  readonly path: string;

  // the Authorization header as the client sent it
  readonly authorization: string | null;

  // the body as text, filled as the proxy passes it on to impd
  readonly body: string;
}

export interface TestImpd {
  // the fault proxy's API on a loopback port, for a client the test builds itself
  readonly url: string;

  // impd's own API, which bypasses the proxy
  readonly impdUrl: string;
  readonly client: ImpClient;
  readonly seedImage: (name: string) => Promise<void>;

  // says what a registry holds, so a later images.add of the reference succeeds
  readonly stubImage: (ref: string, image: StubImage) => void;
  readonly startGuest: (impName: string) => Promise<TestGuest>;
  readonly fireTicker: (label: string) => Promise<void>;
  readonly stop: () => Promise<void>;

  // answers the next calls to a procedure, such as `imps/sleep`, or the next requests to a path,
  // such as `/health`, with a fault in place of impd
  readonly fail: (
    target: string,
    answer: DefinedFault | RawFault,
    options?: FailOptions,
  ) => FaultHandle;

  // leaves matching calls with no answer until the client aborts or the test stops impd
  readonly stall: (target: string) => FaultHandle;
  readonly clearFaults: () => void;

  // destroys every open socket at once, with no close frame
  readonly dropConnections: () => void;

  // holds every byte in both directions, with no FIN, until thaw
  readonly freeze: () => void;
  readonly thaw: () => void;

  // answers the next exec WebSocket with impd's error frame, then closes it
  readonly refuseExec: (error: ExecRefusal) => void;

  // closes each open tunnel control socket with that close code
  readonly closeTunnels: (code: number, reason: string) => void;

  // each oRPC call the proxy forwarded or faulted, in order; the array grows as calls arrive
  readonly calls: readonly RecordedCall[];

  // each request the proxy received, in order; the array grows as requests arrive
  readonly requests: readonly RecordedRequest[];
}

export interface StubImage {
  // the registry's digest of the image: `sha256:` and 64 hex characters
  readonly digest: string;
}

export interface TestGuest {
  // a process in the imp that connects to a reverse forward, by its guest port or its socket's path
  readonly connect: (target: number | string) => Promise<Duplex>;
}
