import { isRefused } from '../../../core/tables/refused';
import type { LogDeps, SessionTap } from '../types';
import type { SessionLogState } from './create-session-log-state';
import { getGenerationBounds } from './get-generation-bounds';
import type { AppendToLog } from './make-append-to-log';
import type { LiveLog } from './session-log-machine';
import type { SessionLogImp } from './session-log-service';

interface RunTapDeps extends Pick<LogDeps, 'log'> {
  readonly append: AppendToLog;
  readonly onProgress: () => void;
}

export function makeRunTap(
  ctx: SessionLogState,
  deps: RunTapDeps,
): (imp: SessionLogImp, entry: LiveLog, tap: SessionTap, life: number) => Promise<void> {
  const stopForFullDisk = async (imp: SessionLogImp, entry: LiveLog): Promise<void> => {
    deps.log.info('imp {id}: stopped the log of session {session}: the disk reached its reserve', {
      id: imp.id,
      session: entry.session,
    });

    ctx.send({ type: 'log.stop', entry });

    await entry.log.stop('disk_full');
  };

  const runTap = async (imp: SessionLogImp, entry: LiveLog, tap: SessionTap, life: number) => {
    try {
      for await (const event of tap.events()) {
        if (event.type === 'stdout') {
          const continues = await deps.append(imp, entry, event.data, life);

          deps.onProgress();

          if (isRefused(continues)) {
            await stopForFullDisk(imp, entry);

            break;
          }

          if (!continues) {
            break;
          }
        } else if (event.type === 'exit') {
          // the next impd hears of this end from the guest
          if (ctx.isForgotten(imp.id, life)) {
            break;
          }

          const end = getGenerationBounds(entry.log.readMeta()).logEnd;

          await ctx.writeEnd(entry, { end, exitCode: toExitCode(event.code, event.signal) });
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOSPC' || error.code === 'EDQUOT')
      ) {
        await stopForFullDisk(imp, entry);
      } else {
        ctx.printError(imp, error);
      }
    } finally {
      ctx.send({ type: 'tap.end', key: entry.key, tap });
      deps.onProgress();
    }
  };

  return runTap;
}

function toExitCode(code: number, signal: number): number | null {
  return signal === 0 ? code : null;
}
