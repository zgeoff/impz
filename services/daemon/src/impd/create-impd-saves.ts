import { readOperation } from '@impz/durable';
import { createMemorySaves } from '../core/life/sleep/create-memory-saves';
import type { MemorySaves, MemorySavesDeps } from '../core/life/sleep/types';
import type { ImpdDeps } from './impd-deps';

interface SaveParts extends Pick<
  MemorySavesDeps,
  'artifacts' | 'findRunner' | 'findRuntime' | 'prepareSleepRows'
> {
  // the imp service, which is built after the saves
  readonly findService: () => {
    readonly wakeDependencies: ReturnType<MemorySavesDeps['findCalls']>;
  };
}

export function createImpdSaves(deps: Readonly<ImpdDeps>, parts: Readonly<SaveParts>): MemorySaves {
  return createMemorySaves({
    findRunner: parts.findRunner,
    findRuntime: parts.findRuntime,
    findCalls: () => parts.findService().wakeDependencies,
    prepareSleepRows: parts.prepareSleepRows,
    storage: deps.storage,
    artifacts: parts.artifacts,
    readOperation: (id) => readOperation(deps.db, id),
    now: deps.clock.now,
  });
}
