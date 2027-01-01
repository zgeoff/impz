import { match } from 'ts-pattern';
import { SYSTEM_AGENT_PATH } from '../../core/drivers/vm/system-agent-path';
import type { AgentStart, ProgramStart } from './types';

export function toAgentStart(start: ProgramStart): AgentStart {
  return match(start)
    .with(
      { kind: 'attach' },
      { kind: 'program' },
      { kind: 'session' },
      (plain): AgentStart => plain,
    )
    .with({ kind: 'agent' }, (agent): AgentStart => ({
      ...agent,
      request: { ...agent.request, outer: true },
      feature: 'outer-exec',
    }))
    .with({ kind: 'copy' }, (copy): AgentStart => ({
      ...copy,
      request: {
        ...copy.request,
        argv: [SYSTEM_AGENT_PATH, ...copy.request.argv],
        user: 'root',
      },
      feature: 'cp',
    }))
    .with({ kind: 'sftp' }, (sftp): AgentStart => ({
      kind: 'program',
      request: { ...sftp.request, argv: [SYSTEM_AGENT_PATH, 'sftp'] },
      feature: 'ssh',
    }))
    .exhaustive();
}
