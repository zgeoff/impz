import type { MessageInitShape } from '@bufbuild/protobuf';
import type { SessionInfoSchema } from '@impz/agent-protocol';
import type { Session } from './types';

export function buildSessionInfo(session: Session): MessageInitShape<typeof SessionInfoSchema> {
  return {
    name: session.name,
    pid: session.pid,
    argv: [...session.argv],
    state: session.exit === null ? 'running' : 'exited',
    attached: session.viewer !== null,
    cols: session.size.cols,
    rows: session.size.rows,
    startedUnixMs: session.startedUnixMs,
    ...(session.exit !== null && { exit: session.exit }),
    executionGeneration: session.generation,
    bootId: session.bootId,
    end: session.ring.end(),
    ...(session.isLogged && { log: true }),
  };
}
