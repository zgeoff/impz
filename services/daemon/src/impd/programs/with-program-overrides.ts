import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { OpenProgram } from '../../services/programs/types';
import type { ExecBackend } from '../../vm/guest-channels/types';

export function withProgramOverrides(
  open: OpenProgram,
  agent: Partial<ExecBackend> | undefined,
): OpenProgram {
  if (agent === undefined) {
    return open;
  }

  return (opening) => {
    const start = opening.start;
    const target = opening.target;
    const name = formatImpTarget(target);

    if (start.kind === 'attach') {
      return agent.openAttach?.(name, start.request, target) ?? open(opening);
    }

    return agent.openExec?.(name, start.request, start.feature, target) ?? open(opening);
  };
}
