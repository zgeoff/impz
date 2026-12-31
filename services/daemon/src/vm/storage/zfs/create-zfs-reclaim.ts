import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { planReclaimStep } from './plan-reclaim-step';
import type { ReclaimStep } from './plan-reclaim-step';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsReclaimContext {
  readonly zfs: ZfsCommands;
  readonly datasets: { readonly staging: string; readonly retired: string };
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly isKernelOopsed: () => boolean;
}

const MAX_RECLAIM_STEPS = 1000;

// zfs refuses a dataset a task still holds with `cannot destroy 'tank/imp/a': dataset is busy`.
const BUSY_DATASET = /'(?<name>[^']+)': dataset is busy/v;

export function createZfsReclaim(ctx: ZfsReclaimContext) {
  const oopsHeld = new Set<string>();

  const reclaim: { running: Promise<void> | null; isWanted: boolean } = {
    running: null,
    isWanted: false,
  };

  // The plan starts at the first retired dataset whose snapshots are all marked. Only its snapshots
  // can have clones to look for, and those can be anywhere in the pool. Every restore waits in this
  // lane, so the whole pool is listed only then.
  const readReclaimStep = async (): Promise<ReclaimStep | null> => {
    const retired = await ctx.zfs.listIfPresent(ctx.datasets.retired);

    const next = retired.find(
      (dataset) =>
        dataset.type === 'filesystem' &&
        dataset.name !== ctx.datasets.retired &&
        !retired.some((entry) => isSnapshotOf(entry, dataset) && !entry.deferDestroy),
    );

    if (next === undefined) {
      return null;
    }

    if (!retired.some((entry) => isSnapshotOf(entry, next))) {
      return { kind: 'destroy', name: next.name };
    }

    const entries = await ctx.listAll();

    return planReclaimStep(entries, ctx.datasets);
  };

  const runReclaimStep = async (): Promise<boolean> => {
    const next = await readReclaimStep();

    if (next === null) {
      return true;
    }

    const action = await match(next)
      .with({ kind: 'promote' }, async (step) => {
        await ctx.zfs.promote(step.name);

        return 'promoted';
      })
      .with({ kind: 'rename' }, async (step) => {
        await ctx.zfs.rename(step.name, step.to);

        return 'renamed';
      })
      .with({ kind: 'destroy' }, async (step) => {
        await ctx.zfs.destroy(step.name);

        return 'destroyed';
      })
      .exhaustive();

    getImpdLogger('zfs').info('reclaim: {action} {name}', { action, name: next.name });

    return false;
  };

  const runReclaim = async (runStep: () => Promise<boolean>): Promise<void> => {
    try {
      for (let step = 0; step < MAX_RECLAIM_STEPS; step += 1) {
        const isDone = await runStep();

        if (isDone) {
          return;
        }
      }

      getImpdLogger('zfs').info('reclaim stopped after {steps} steps', {
        steps: String(MAX_RECLAIM_STEPS),
      });
    } catch (error) {
      const message = getErrorMessage(error);
      const busy = BUSY_DATASET.exec(message)?.groups?.['name'];

      // A dataset that a kernel oops holds stays busy until the host reboots, so it is logged once.
      if (busy !== undefined && ctx.isKernelOopsed()) {
        if (!oopsHeld.has(busy)) {
          oopsHeld.add(busy);

          getImpdLogger('zfs').warning(
            'reclaim failed: {message}; a kernel oops holds {busy} until the host reboots, so impd logs it once',
            { message, busy },
          );
        }

        return;
      }

      getImpdLogger('zfs').warning('reclaim failed: {message}', { message });
    }
  };

  const startReclaim = (): void => {
    reclaim.isWanted = true;

    if (reclaim.running !== null) {
      return;
    }

    const runPasses = async () => {
      while (reclaim.isWanted) {
        reclaim.isWanted = false;

        await runReclaim(() => ctx.runSerial(runReclaimStep));
      }

      reclaim.running = null;
    };

    reclaim.running = runPasses();
  };

  const waitForReclaim = async (): Promise<void> => {
    await reclaim.running;
  };

  return { runReclaimStep, runReclaim, startReclaim, waitForReclaim };
}

function isSnapshotOf(entry: ZfsEntry, dataset: ZfsEntry): boolean {
  return entry.type === 'snapshot' && entry.name.startsWith(`${dataset.name}@`);
}
