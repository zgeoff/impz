import type { Check } from '@impz/daemon/host/core/ask';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { OpenTables } from '@impz/daemon/host/core/tables';
import type { Connection, ImpID, Log, Stop } from '@impz/daemon/host/core/types';
import type { Core } from '../core/core';
import type { Feature } from '../core/feature';
import type { Guest } from '../core/held';
import type { Imps } from '../core/imps';

export interface GuestSetUp {
  // good for this VM only
  readonly vmID: string;
  readonly env: readonly string[];
}

export interface SetUp {
  // the code for a program that can't do without
  readonly refusal: string;

  // has 10 s, which the service counts; null when there is nothing to give
  readonly prepare: (guest: Guest, signal: Stop) => Promise<GuestSetUp | Refused | null>;
}

export interface Terminal {
  readonly columns: number;
  readonly rows: number;
}

export interface ProgramStart {
  readonly kind: 'program' | 'session' | 'attach' | 'copy' | 'agent';
  readonly argv: readonly string[];

  // the caller's, which win over those of the set-up
  readonly env: readonly string[];
  readonly user?: string;
  readonly folder?: string;
  readonly terminal?: Terminal;
  readonly session?: string;
  readonly killAfterMs?: number;
  readonly droppedCapabilities?: readonly string[];

  // for a session: its output goes into a log
  readonly isLogged?: boolean;

  // for an attach: where in the output of which run to begin
  readonly resumeFrom?: { readonly generation: string; readonly offset: number };
}

export interface ProgramStream extends Connection {
  // the run of the named session that this stream belongs to; null for a plain program
  readonly generation: string | null;
  readonly ended: Promise<void>;
}

export interface ProgramRequest {
  readonly start: ProgramStart;

  // only an attach may say false
  readonly wakes: boolean;
  readonly needsSetUp: boolean;

  // ends the wait, and closes the stream once it is open
  readonly signal: Stop;
}

export type SessionListener = (guest: Guest, stream: ProgramStream) => void;

export interface Programs extends Feature {
  readonly openProgram: (
    id: ImpID,
    by: Check,
    request: ProgramRequest,
  ) => Promise<ProgramStream | Refused>;

  // What a guest needs before a program starts. One part adds it, while the parts are made: a second
  // one throws, and so does one that comes after the start.
  readonly addSetUp: (setUp: SetUp) => void;

  // called right after the open, with the guest that runs the session, while it still has the first
  // output
  readonly onSessionOpened: (listener: SessionListener) => void;
}

export interface ProgramDeps {
  readonly imps: Pick<Imps, 'openGuest' | 'withImp' | 'writeImp'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly now: () => number;
  readonly log: Log;

  // the guest agent's protocol, from the drivers; has 10 s to open, and then throws
  readonly openStream: (
    dial: Guest['dial'],
    start: ProgramStart,
  ) => Promise<ProgramStream | Refused>;
}
