import type { OperationRunner } from '@impz/durable';
import { CAPTURE_KIND } from '../core/capture/read-open-captures';
import { GROW_KIND, RESTORE_KIND } from '../core/events/constants';
import type { Beginner } from '../core/events/create-beginner';
import { formatOperationPrincipal } from '../core/events/format-operation-principal';
import { CLAIM_WAKE_KIND, TEMPLATE_RESTORE_KIND, WAKE_KIND } from '../core/life/load/wake-params';
import { REMOVE_KIND } from '../core/life/remove/read-open-removals';
import { FORCED_SLEEP_KIND, SLEEP_KIND } from '../core/life/sleep/sleep-params';
import { BOOT_KIND } from '../core/life/start/boot-params';
import { STOP_KIND } from '../core/life/stop/create-stored-stops';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';

// The work that starts and ends the VM of an imp, and its removal. A caller may ask for it, and impd
// does it on its own too, such as when an imp is idle.
export const LIFE_KINDS: readonly string[] = [
  BOOT_KIND,
  CLAIM_WAKE_KIND,
  FORCED_SLEEP_KIND,
  REMOVE_KIND,
  SLEEP_KIND,
  STOP_KIND,
  TEMPLATE_RESTORE_KIND,
  WAKE_KIND,
];

const OWN_ROW_KINDS: ReadonlySet<string> = new Set([
  GROW_KIND,
  REMOVE_KIND,
  RESTORE_KIND,
  STOP_KIND,
]);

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

      const named =
        starter === null ? input : { ...input, principal: formatOperationPrincipal(starter) };

      const queued = await runner.start(definition, named, check);

      // a capture already has the name of whoever asked for it
      if (starter !== null || definition.kind === CAPTURE_KIND) {
        beginner.noteStored(queued.operationId);
      }

      return queued;
    },
    run: (id, guard) => {
      // these store their own row, in the transaction that checks their caller again
      if (guard !== undefined && OWN_ROW_KINDS.has(guard.kind)) {
        beginner.noteStored(id);
      }

      return runner.run(id, guard);
    },
  };
}
