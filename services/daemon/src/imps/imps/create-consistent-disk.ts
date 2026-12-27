import { getErrorMessage } from '@impz/shared';
import type { HeldRecord } from '../../core/turns/types';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { sendFreeze, sendThaw } from '../../vm/agent-client/send-agent-request';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import type { ImpCheckpointHooks } from './imp-service';

export const FREEZE_TIMEOUT_MS = 10_000;

export interface DiskFreezer {
  readonly freeze: (dial: AgentDial, timeoutMs: number) => Promise<void>;
  readonly thaw: (dial: AgentDial) => Promise<void>;
}

interface ConsistentDiskDeps {
  readonly imps: Pick<ImpCheckpointHooks, 'requireRunningImp' | 'dialImp'>;
  readonly freezer?: DiskFreezer | undefined;
}

export type WithConsistentDisk = <T>(
  found: HeldRecord,
  action: string,
  task: () => Promise<T>,
) => Promise<T>;

export function createConsistentDisk(deps: ConsistentDiskDeps): WithConsistentDisk {
  const freezer = deps.freezer ?? { freeze: sendFreeze, thaw: sendThaw };

  return async (found, action, task) => {
    if (found.state === 'stopped' || found.state === 'error') {
      return task();
    }

    // A sleeping guest wakes first, because its memory snapshot holds page cache it has not yet
    // written to the disk.
    const imp = found.state === 'sleeping' ? await deps.imps.requireRunningImp(found) : found;

    if (imp.state !== 'running') {
      throw buildInvalidStateError(imp.state, ['running', 'stopped', 'error'], action);
    }

    try {
      await freezer.freeze(deps.imps.dialImp(imp), FREEZE_TIMEOUT_MS);

      return await task();
    } finally {
      try {
        await freezer.thaw(deps.imps.dialImp(imp));
      } catch (error) {
        const message = getErrorMessage(error);

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .warning('thaw failed (the agent thaws on its own): {message}', { message });
      }
    }
  };
}
