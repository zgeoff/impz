import type { Socket } from 'node:net';
import type { TestExecSize } from '../types';
import type { OutputRing } from './create-output-ring';
import type { GuestExit, GuestProcess } from './start-guest-process';

// the client that holds a session
export interface SessionViewer {
  readonly socket: Socket;

  // the output that its connection has yet to take
  queuedBytes: number;
}

// a named session of the stand-in guest, with the program that the exec handler plays in it
export interface Session {
  readonly name: string;

  // sessions count up, so an older one of a name can't take the place of a newer one's record
  readonly seq: number;
  readonly argv: readonly string[];
  readonly pid: number;
  readonly generation: string;
  readonly bootId: string;
  readonly isLogged: boolean;
  readonly dropSysAdmin: boolean;
  readonly startedUnixMs: number;
  readonly ring: OutputRing;
  readonly process: GuestProcess;
  readonly taps: Set<Socket>;

  // the offset that a tap has read up to
  tapped: number;
  size: TestExecSize;
  viewer: SessionViewer | null;
  exit: GuestExit | null;
  killTimer: ReturnType<typeof setTimeout> | null;

  // runs while a logged program waits for a tap to read its output
  tapTimer: ReturnType<typeof setTimeout> | null;

  // no tap came in time, so the program runs on and the ring drops what no tap has read
  isTapless: boolean;

  // the exit of a logged program that still waits for a tap
  heldExit: GuestExit | null;
}
