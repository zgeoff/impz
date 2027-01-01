import { toAgentStart } from '../../services/programs/to-agent-start';
import type { ExecBackend, OpenProgram } from '../../services/programs/types';

export function withProgramOverrides(
  open: OpenProgram,
  agent: Partial<ExecBackend> | undefined,
): OpenProgram {
  if (agent === undefined) {
    return open;
  }

  return async (id, by, opening) => {
    const start = toAgentStart(opening.start);

    const stream =
      start.kind === 'attach'
        ? await agent.openAttach?.(id, start.request)
        : await agent.openExec?.(id, start.request);

    return stream === undefined ? open(id, by, opening) : { ...stream, impID: id, name: id };
  };
}
