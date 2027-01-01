import { match } from 'ts-pattern';
import type { Refused } from '../../core/tables/refused';
import type { CheckedTarget } from '../../core/write-imp/ask';
import type {
  AgentStart,
  OpenGuestProgram,
  OpenProgram,
  ProgramStart,
} from '../../services/programs/types';
import { SYSTEM_AGENT_PATH } from '../../vm/imps-contract/system-agent-path';

type WithRefusal = <T>(work: () => Promise<T>) => Promise<T | Refused>;

// The service still throws its refusals, and `withRefusal` says how a caller reads one.
export function makeOpenProgram(open: OpenGuestProgram, withRefusal: WithRefusal): OpenProgram {
  return (id, by, opening) =>
    withRefusal(async () => {
      const target: CheckedTarget = {
        kind: 'resolved',
        imp: { id, name: id, project: null },
        by,
        signal: opening.signal,
      };

      const opened = await open({
        target,
        start: toAgentStart(opening.start),
        wakes: opening.wakes,
        needsSetUp: opening.needsSetUp,
      });

      return { ...opened, impID: id };
    });
}

function toAgentStart(start: ProgramStart): AgentStart {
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
