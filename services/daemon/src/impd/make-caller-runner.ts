import type { OperationRunner } from '@impz/durable';
import type { Beginner } from '../core/events/create-beginner';
import { formatOperationPrincipal } from '../core/events/format-operation-principal';
import { CLAIM_WAKE_KIND, TEMPLATE_RESTORE_KIND, WAKE_KIND } from '../core/life/load/wake-params';
import { FORCED_SLEEP_KIND, SLEEP_KIND } from '../core/life/sleep/sleep-params';
import { BOOT_KIND } from '../core/life/start/boot-params';
import { STOP_KIND } from '../core/life/stop/create-stored-stops';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';

// The work that starts and ends the VM of an imp. A caller may ask for it, and impd does it on its
// own too, such as when an imp is idle.
export const LIFE_KINDS: readonly string[] = [
  BOOT_KIND,
  CLAIM_WAKE_KIND,
  FORCED_SLEEP_KIND,
  SLEEP_KIND,
  STOP_KIND,
  TEMPLATE_RESTORE_KIND,
  WAKE_KIND,
];

// The same runner, which stores the life work of an imp in the name of the caller who asked for it,
// and tells that caller's call of it.
export function makeCallerRunner(
  runner: OperationRunner<ImpTransaction>,
  beginner: Pick<Beginner, 'readStarter' | 'noteStored'>,
): OperationRunner<ImpTransaction> {
  return {
    ...runner,
    start: async (definition, input, check) => {
      const isLife = LIFE_KINDS.includes(definition.kind) && input.parentId === null;
      const starter = isLife ? beginner.readStarter() : null;

      if (starter === null) {
        return runner.start(definition, input, check);
      }

      const queued = await runner.start(
        definition,
        { ...input, principal: formatOperationPrincipal(starter) },
        check,
      );

      beginner.noteStored(queued.operationId);

      return queued;
    },
    run: (id, guard) => {
      // a stop stores its own row, in the transaction that checks its caller again
      if (guard?.kind === STOP_KIND) {
        beginner.noteStored(id);
      }

      return runner.run(id, guard);
    },
  };
}
