import type { OpenProgram, ProgramStart } from '../../services/programs/types';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import type { AgentExecRequest } from '../../vm/agent-client/exec-stream';
import type { ExecBackend } from '../../vm/guest-channels/types';

export function buildCommandStreams(openProgram: OpenProgram): ExecBackend {
  return {
    openExec: (name, request, feature, target) =>
      openProgram({
        target: target ?? { kind: 'name', name },
        start: { kind: pickStartKind(request, feature), request, feature },
        needsSetUp: request.require?.includes('broker') === true,
        wakes: true,
      }),
    openAttach: (name, request, target) =>
      openProgram({
        target: target ?? { kind: 'name', name },
        start: { kind: 'attach', request },
        needsSetUp: request.require?.includes('broker') === true,
        wakes: request.wake ?? true,
      }),
  };
}

function pickStartKind(
  request: AgentExecRequest,
  feature: AgentFeature | undefined,
): Exclude<ProgramStart['kind'], 'attach'> {
  if (request.outer === true) {
    return 'agent';
  }

  if (feature === 'cp') {
    return 'copy';
  }

  return request.session === undefined ? 'program' : 'session';
}
