import type { AgentExecRequest } from '../../vm/agent-client/exec-stream';

export function pickLegacyStartKind(request: Pick<AgentExecRequest, 'outer' | 'session'>) {
  if (request.outer === true) {
    return 'agent';
  }

  return request.session === undefined ? 'program' : 'session';
}
