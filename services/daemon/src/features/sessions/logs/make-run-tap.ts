import { match } from 'ts-pattern';
import { isRefused } from '../../../core/tables/refused';
import type { LogDeps, SessionTap, TapEvent } from '../types';
import type { SessionLogState } from './create-session-log-state';
import { getGenerationBounds } from './get-generation-bounds';
import type { AppendToLog } from './make-append-to-log';
import type { LiveLog } from './session-log-machine';
import type { SessionLogImp } from './session-log-service';

interface RunTapDeps extends Pick<LogDeps, 'log'> {
  readonly append: AppendToLog;
  readonly onProgress: () => void;
}

type CopyStep = 'next' | 'done' | 'disk-full';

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

  const copyEvent = (imp: SessionLogImp, entry: LiveLog, event: TapEvent, life: number) =>
    match(event)
      .with({ type: 'stdout' }, async (output): Promise<CopyStep> => {
        const continues = await deps.append(imp, entry, output.data, life);

        deps.onProgress();

        if (isRefused(continues)) {
          return 'disk-full';
        }

        return continues ? 'next' : 'done';
      })
      .with({ type: 'exit' }, async (exit): Promise<CopyStep> => {
        // the next impd hears of this end from the guest
        if (ctx.isForgotten(imp.id, life)) {
          return 'done';
        }

        const end = getGenerationBounds(entry.log.readMeta()).logEnd;

        await ctx.writeEnd(entry, { end, exitCode: toExitCode(exit.code, exit.signal) });

        return 'next';
      })
      .with({ type: 'stderr' }, { type: 'detached' }, (): Promise<CopyStep> =>
        Promise.resolve('next'),
      )
      .exhaustive();

  const copyTap = async (
    imp: SessionLogImp,
    entry: LiveLog,
    tap: SessionTap,
    life: number,
  ): Promise<Exclude<CopyStep, 'next'>> => {
    try {
      for await (const event of tap.events()) {
        const step = await copyEvent(imp, entry, event, life);

        if (step !== 'next') {
          return step;
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOSPC' || error.code === 'EDQUOT')
      ) {
        return 'disk-full';
      }

      ctx.printError(imp, error);
    }

    return 'done';
  };

  const runTap = async (imp: SessionLogImp, entry: LiveLog, tap: SessionTap, life: number) => {
    try {
      const ended = await copyTap(imp, entry, tap, life);

      await match(ended)
        .with('disk-full', () => stopForFullDisk(imp, entry))
        .with('done', () => Promise.resolve())
        .exhaustive();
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
