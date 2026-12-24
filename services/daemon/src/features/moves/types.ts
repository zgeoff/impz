import type { Core, ImpID, Json, Refused } from '../../core/types';

export type PeerCall = 'check' | 'open' | 'index' | 'accept' | 'done' | 'drop';

export interface MovesNeeds extends Omit<Core, 'start'> {
  // the issuer of a trusted host, by its name or its issuer
  readonly readPeerIssuer: (to: string) => Promise<string | null>;

  // Throws when no answer that the peer signed comes back. A refusal by the peer is an answer.
  readonly callPeer: (peer: string, call: PeerCall, ask: Json) => Promise<unknown>;
  readonly readPeer: (
    peer: string,
    file: Readonly<{ ticket: string; digest: string }>,
  ) => Promise<ReadableStream<Uint8Array>>;
  readonly checkRoom: () => Promise<Refused | null>;

  // starts work that nobody waits for
  readonly runSoon: (label: string, work: () => Promise<void>) => void;
  readonly wait: (durationMs: number) => Promise<void>;
  readonly createID: () => string;
  readonly now: () => number;
  readonly writeLog: (message: string, values: Readonly<Record<string, string>>) => void;
}

export type SendPhase = 'preparing' | 'offered' | 'moved' | 'removing' | 'removed' | 'aborted';

export type ReceivePhase = 'fetching' | 'asking' | 'here' | 'done' | 'dropping' | 'dropped';

interface TicketRow {
  readonly id: string;
  readonly impID: ImpID;
  readonly peer: string;

  // JSON: the refusal that ended it
  readonly why: string | null;

  // JSON: what stayed behind
  readonly leftBehind: string;
  readonly changedAtMs: number;
}

export interface SendTicket extends TicketRow {
  readonly phase: SendPhase;

  // JSON, from the phase "offered" on
  readonly moveIndex: string | null;

  // JSON of the second export, from the phase "moved" on
  readonly rights: string | null;
}

export interface ReceiveTicket extends TicketRow {
  readonly phase: ReceivePhase;
}

export interface MoveTables {
  readonly send_tickets: SendTicket;
  readonly receive_tickets: ReceiveTicket;
}

// what a step of a ticket leaves to do
export type StepResult = 'again' | 'wait';
