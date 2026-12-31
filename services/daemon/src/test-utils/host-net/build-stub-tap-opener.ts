import type { ResumeFrom } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import type { ExecStream } from '../../vm/agent-client/exec-stream';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';

interface TapCall {
  readonly session: string;
  readonly resumeFrom: ResumeFrom | undefined;
}

export function buildStubTapOpener() {
  const calls: TapCall[] = [];
  const answers: (() => Promise<ExecStream | Refused>)[] = [];

  return {
    calls,
    answers,
    openTap: (_dial: AgentDial, session: string, resumeFrom?: ResumeFrom) => {
      calls.push({ session, resumeFrom });

      const answer = answers.shift() ?? (() => Promise.reject(new Error('no tap queued')));

      return answer();
    },
  };
}
