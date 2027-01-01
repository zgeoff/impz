import type { Socket } from 'node:net';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { FRAME_TYPES, encodeJsonFrame } from '@impz/agent-protocol';
import type { SessionInfoSchema } from '@impz/agent-protocol';

// The activity of an agent from before the output offsets. The schema's encoder always writes the
// offset fields, so this answer is plain JSON.
export function sendOldActivity(
  socket: Socket,
  execSessions: number,
  sessions: readonly MessageInitShape<typeof SessionInfoSchema>[],
): void {
  socket.end(
    encodeJsonFrame(FRAME_TYPES.response, {
      tcp_established: 0,
      exec_sessions: execSessions,
      load1: 0,
      sessions: sessions.map((session) => ({
        name: session.name ?? '',
        pid: session.pid ?? 0,
        argv: session.argv ?? [],
        state: session.state ?? '',
        attached: session.attached ?? false,
        cols: session.cols ?? 0,
        rows: session.rows ?? 0,
        started_unix_ms: session.startedUnixMs ?? 0,
        ...(session.exit !== undefined && {
          exit: { code: session.exit.code ?? 0, signal: session.exit.signal ?? 0 },
        }),
      })),
    }),
  );
}
