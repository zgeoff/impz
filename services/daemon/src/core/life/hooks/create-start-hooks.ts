import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StartTimer } from '../../../platform/process/start-timer';
import type { SlotLease } from '../../drivers/network/slot-lease';
import { buildRefused } from '../../tables/refused';
import { askHook } from './ask-hook';
import { StartRefusalError } from './start-refusal-error';
import type { StartHookCalls, StartPart, StartTarget } from './types';

interface StartHookDeps {
  readonly parts: readonly StartPart[];
  readonly startTimer: StartTimer;
}

type FreeSlot = (lease: SlotLease, signal: AbortSignal) => Promise<void>;

// Asks one part after another, in the order of the list.
export function createStartHooks(deps: Readonly<StartHookDeps>): StartHookCalls {
  const startTimer = deps.startTimer;

  // The answers that a part still works on, by lease and part. The part is not asked again until it
  // ends, so an earlier run never frees a slot that a later one gave away.
  const freeing = new Map<string, Promise<void>>();

  const joinFreeing = async (
    part: string,
    free: FreeSlot,
    lease: SlotLease,
    signal: AbortSignal,
  ): Promise<void> => {
    const key = JSON.stringify([lease.leaseId, part]);
    const current = freeing.get(key);

    if (current !== undefined) {
      await current;

      return;
    }

    const started = free(lease, signal);

    freeing.set(key, started);

    try {
      await started;
    } finally {
      freeing.delete(key);
    }
  };

  return {
    requireStart: async (imp, cancelled) => {
      const target = { id: imp.id, name: imp.name };

      for (const part of deps.parts) {
        const hook = part.hooks?.beforeStart;

        if (hook === undefined) {
          continue;
        }

        const reply = await askHook((signal) => hook(target, signal), { startTimer, cancelled });

        if (reply.kind === 'no answer') {
          throw buildSilence(target, part.name, reply.error);
        }

        const refusal = reply.value;

        if (refusal === null) {
          continue;
        }

        if (part.hookCodes?.start?.includes(refusal.code) !== true) {
          throw buildSilence(
            target,
            part.name,
            new Error(`undeclared start refusal ${refusal.code}`),
          );
        }

        throw new StartRefusalError(refusal);
      }
    },
    runAfterStart: async (guest) => {
      const target = { id: guest.id, name: guest.name, vmId: guest.vmId };

      for (const part of deps.parts) {
        const hook = part.hooks?.afterStart;

        if (hook === undefined) {
          continue;
        }

        const reply = await askHook((signal) => hook(target, signal), { startTimer });

        if (reply.kind === 'no answer') {
          getImpdLogger('imps')
            .with({ imp: guest.name })
            .warning('{part} did not finish its part of the start: {error}', {
              part: part.name,
              error: reply.error.message,
            });
        }
      }
    },
    runAfterSlotFreed: async (lease) => {
      const silent: string[] = [];

      for (const part of deps.parts) {
        const hook = part.hooks?.afterSlotFreed;

        if (hook === undefined) {
          continue;
        }

        const reply = await askHook((signal) => joinFreeing(part.name, hook, lease, signal), {
          startTimer,
        });

        if (reply.kind === 'no answer') {
          silent.push(part.name);

          getImpdLogger('imps').warning('{part} did not let slot {slot} go: {error}', {
            part: part.name,
            slot: String(lease.slot),
            error: reply.error.message,
          });
        }
      }

      return silent;
    },
  };
}

function buildSilence(imp: StartTarget, part: string, error: Error): StartRefusalError {
  getImpdLogger('imps')
    .with({ imp: imp.name })
    .warning('{part} gave no answer to the start: {error}', { part, error: error.message });

  return new StartRefusalError(
    buildRefused(
      'SERVICE_UNAVAILABLE',
      `${imp.name} did not start, because the ${part} part of impd gave no answer. Start it again.`,
    ),
    error,
  );
}
