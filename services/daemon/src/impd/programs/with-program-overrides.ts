import { SYSTEM_AGENT_PATH } from '../../core/drivers/vm/system-agent-path';
import { withRefusal } from '../../core/fits/with-refusal';
import { isRefused } from '../../core/tables/refused';
import { toAgentStart } from '../../services/programs/to-agent-start';
import type { ExecBackend, OpenProgram } from '../../services/programs/types';
import { toAgentRefusal } from '../to-agent-refusal';

export function withProgramOverrides(
  open: OpenProgram,
  agent: Partial<ExecBackend> | undefined,
): OpenProgram {
  if (agent === undefined) {
    return open;
  }

  return async (id, by, opening) => {
    const start = toAgentStart(opening.start, SYSTEM_AGENT_PATH);

    const stream = await withRefusal(async () => {
      const opened =
        start.kind === 'attach'
          ? await agent.openAttach?.(id, start.request)
          : await agent.openExec?.(id, start.request);

      return opened;
    }, toAgentRefusal);

    if (stream === undefined) {
      return open(id, by, opening);
    }

    return isRefused(stream) ? stream : { ...stream, impID: id, name: id };
  };
}
