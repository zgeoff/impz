import type { Socket } from 'node:net';
import {
  ExitSchema,
  FRAME_TYPES,
  StartedSchema,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { AgentFrame, Request } from '@impz/agent-protocol';
import type { TestExecHandler } from '../types';
import { startGuestProcess } from './start-guest-process';

export interface GuestExecOptions {
  // the connection impd opened for this exec, and the request it sent on it
  readonly socket: Socket;
  readonly request: Request;
  readonly imp: string;
  readonly pid: number;
  readonly handler: TestExecHandler;

  // an older agent ignores the kill grace
  readonly lacksKillGrace: boolean;
  readonly reportError: (error: unknown) => void;
}

export interface GuestExec {
  // each frame impd sends after the request
  readonly readFrame: (frame: AgentFrame) => void;

  // ends the connection with no exit, as a VM that stops does
  readonly end: () => void;
}

// The agent's side of one exec, after agent/internal/feature/exec/exec.go: it answers STARTED, hands
// the frames impd sends to the handler, and answers EXIT with what the handler returns.
export function startGuestExec(options: Readonly<GuestExecOptions>): GuestExec {
  const socket = options.socket;
  const killGraceMs = options.lacksKillGrace ? null : readKillGraceMs(options.request);

  const writeFrame = (frame: Uint8Array): void => {
    if (socket.writable) {
      socket.write(frame);
    }
  };

  const end = (): void => {
    process.end();
    socket.destroy();
  };

  writeFrame(
    encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
      pid: options.pid,
      ...(killGraceMs !== null && { killGraceMs }),
    }),
  );

  const process = startGuestProcess({
    request: options.request,
    imp: options.imp,
    handler: options.handler,
    killGraceMs,
    onOutput: (channel, bytes) => {
      writeFrame(encodeFrame(FRAME_TYPES[channel], bytes));
    },
    onExit: (exit) => {
      // the connection stays open until impd closes it, as the agent's does
      writeFrame(encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, exit));
    },
    onDrop: end,
    onBroken: end,
    reportError: options.reportError,
  });

  socket.once('close', end);

  return { readFrame: process.readFrame, end };
}

// agent/internal/feature/exec/group.go's MaxKillGrace
const MAX_KILL_GRACE_MS = 60_000;

// the grace the agent applies, which STARTED names; a terminal gets none
function readKillGraceMs(request: Readonly<Request>): number | null {
  const asked = request.killGraceMs ?? 0;

  return request.tty === true || asked === 0 ? null : Math.min(asked, MAX_KILL_GRACE_MS);
}
