import { match } from 'ts-pattern';
import type { AgentStart, ProgramStart } from './types';

export function toAgentStart(start: ProgramStart, systemAgentPath: string): AgentStart {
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
        argv: [systemAgentPath, ...copy.request.argv],
        user: 'root',
      },
      feature: 'cp',
    }))
    .with({ kind: 'sftp' }, (sftp): AgentStart => ({
      kind: 'program',
      request: { ...sftp.request, argv: [systemAgentPath, 'sftp'] },
      feature: 'ssh',
    }))
    .exhaustive();
}
