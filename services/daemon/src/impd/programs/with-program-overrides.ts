import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { ExecBackend, OpenGuestProgram } from '../../services/programs/types';

export function withProgramOverrides(
  open: OpenGuestProgram,
  agent: Partial<ExecBackend> | undefined,
): OpenGuestProgram {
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
