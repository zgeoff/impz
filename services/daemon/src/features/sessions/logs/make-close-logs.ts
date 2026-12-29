import { existsSync } from 'node:fs';
import type { SessionLogState } from './create-session-log-state';
import { getGenerationDir, pruneTombstones } from './read-session-log-range';
import type { LiveLog } from './session-log-machine';
import type { SessionLogImp } from './session-log-service';

export function makeCloseLogs(
  state: SessionLogState,
  load: (imp: SessionLogImp, life: number) => Promise<void>,
) {
  const mayEnd = async (imp: SessionLogImp, life: number) => {
    const current = imp.checkEnd === undefined ? true : await imp.checkEnd();

    return current && !state.isForgotten(imp.id, life);
  };

  const close = async (imp: SessionLogImp, life: number) => {
    try {
      if (!(await mayEnd(imp, life))) {
        return;
      }

      await load(imp, life);

      const entries = state
        .listLive(imp.id)
        .filter((entry) => entry.directory === imp.sessionLogsDir);

      for (const entry of entries) {
        if (!(await mayEnd(imp, life))) {
          return;
        }

        if (state.isCurrent(entry)) {
          await writeEnd(imp, entry);
        }
      }

      const current = await mayEnd(imp, life);

      if (current) {
        pruneTombstones(imp.sessionLogsDir);
      }
    } catch (error) {
      state.printError(imp, error);
    }
  };

  const writeEnd = async (imp: SessionLogImp, entry: LiveLog) => {
    try {
      await state.writeEnd(entry, {});
    } catch (error) {
      state.printError(imp, error);
    }
  };

  return {
    endImp: (imp: SessionLogImp) => {
      const life = state.readLife(imp.id);

      return state.runClose(imp.id, () => close(imp, life));
    },
    writeUnsavedEnds: async (imp: SessionLogImp) => {
      for (const entry of state.listUnsaved(imp.id)) {
        if (entry.directory !== imp.sessionLogsDir || state.findUnsaved(entry.key) !== entry) {
          continue;
        }

        if (!existsSync(getGenerationDir(imp.sessionLogsDir, entry.generation))) {
          state.send({ type: 'log.release', entry });
          continue;
        }

        await writeEnd(imp, entry);
      }
    },
  };
}
