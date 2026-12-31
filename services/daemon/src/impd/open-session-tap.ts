import type { ResumeFrom } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import * as z from 'zod';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { openTapStream } from '../vm/agent-client/exec-stream';
import type { ExecStream } from '../vm/agent-client/exec-stream';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import type { AgentDial } from '../vm/imps-contract/agent-dial';

export async function openSessionTap(
  dial: AgentDial,
  session: string,
  from?: ResumeFrom,
): Promise<ExecStream | Refused> {
  try {
    return await openTapStream(dial, session, from);
  } catch (error) {
    if (isAgentError(error, 'NO_SESSION', 'BAD_REQUEST')) {
      return buildRefused('NOT_FOUND', getErrorMessage(error), z.json().parse(error.data ?? null));
    }

    throw error;
  }
}
