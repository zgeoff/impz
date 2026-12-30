import { OperationStepError, readOperation } from '@impz/durable';
import type { StepContext } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readImageArtifact } from '../../platform/db/create-image';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ObservedImpFact } from '../state/types';
import { toHeldRecord } from '../turns/to-held-record';
import type { HeldRecord } from '../turns/types';
import { growNewDisk } from './grow-new-disk';
import type { CreateDiskSizing, CreateParams, CreateSteps, HeldCreate } from './types';

interface NewBootOptions {
  readonly isRefusalKept: false;
  readonly isResumed: boolean;
  readonly signal: AbortSignal;
}

interface CreateStepDeps {
  readonly db: ImpDatabase;
  readonly addSlot: (slot: number) => Promise<void>;

  // removes what a cut run may have left of the imp's disk
  readonly clearDisk: (id: string) => Promise<void>;
  readonly createDisk: (id: string, storageKey: string) => Promise<void>;
  readonly diskSizing: CreateDiskSizing;
  readonly bootImp: (
    imp: HeldRecord,
    diskReady: Promise<unknown>,
    options: NewBootOptions,
  ) => Promise<HeldRecord>;
  readonly updateState: (imp: HeldRecord, fact: ObservedImpFact) => Promise<HeldRecord>;

  // removes the imp and everything it claimed
  readonly removeImp: (imp: HeldRecord) => Promise<void>;
  readonly held: ReadonlyMap<string, HeldCreate>;
}

export function createCreateSteps(deps: Readonly<CreateStepDeps>): CreateSteps {
  const getHeld = (impId: string | null): HeldCreate => {
    const create = impId === null ? undefined : deps.held.get(impId);

    invariant(create !== undefined, `the create of imp ${String(impId)} runs without its lock`);

    return create;
  };

  // the imp as its row is now, under the lock that the create holds
  const readHeldImp = async (create: HeldCreate): Promise<HeldRecord> => {
    const row = await readImpById(deps.db, create.imp.id);

    invariant(row !== undefined, `imp ${create.imp.id} went while its create held its lock`);

    return toHeldRecord(create.imp, row);
  };

  const createDiskCopy = async (create: HeldCreate, imp: HeldRecord): Promise<void> => {
    const started = performance.now();

    invariant(imp.imageArtifactId !== null, 'a create names the image its disk is copied from');

    const image = await readImageArtifact(deps.db, imp.imageArtifactId);

    invariant(image !== undefined, `imp ${imp.id} holds an image that is gone`);

    if (create.isResumed) {
      await deps.clearDisk(imp.id);
    }

    await deps.createDisk(imp.id, image.storageKey);

    create.hasDisk = true;
    create.timing.cloneMs = Math.round(performance.now() - started);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('disk cloned in {cloneMs}ms', { cloneMs: String(create.timing.cloneMs) });
  };

  const bootNewImp = async (
    create: HeldCreate,
    imp: HeldRecord,
    signal: AbortSignal,
  ): Promise<void> => {
    // The boot that a restart cut may have written the disk, so it starts from a new copy
    if (!create.hasDisk) {
      await createDiskCopy(create, imp);
    }

    const bootStarted = performance.now();
    const timing = { sizeMs: 0 };

    const sizeDisk = async (): Promise<void> => {
      await growNewDisk(deps.diskSizing, imp, { diskBytes: imp.diskBytes, isGrowPending: false });

      timing.sizeMs = Math.round(performance.now() - bootStarted);
    };

    const sizing = sizeDisk();

    ignoreRejection(sizing, 'the boot reads the same promise');

    try {
      await deps.bootImp(imp, sizing, {
        isRefusalKept: false,
        isResumed: create.isResumed,
        signal,
      });
    } finally {
      const [sized] = await Promise.allSettled([sizing]);

      create.isDiskBroken = sized.status === 'rejected';
    }

    const ended = performance.now();

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info(
        'created in {totalMs}ms record={recordMs}ms clone={cloneMs}ms size={sizeMs}ms boot={bootMs}ms',
        {
          totalMs: String(Math.round(ended - create.startedAtMs)),
          recordMs: String(create.timing.recordMs ?? 0),
          cloneMs: String(create.timing.cloneMs ?? 0),
          sizeMs: String(timing.sizeMs),
          bootMs: String(Math.round(ended - bootStarted)),
        },
      );
  };

  return {
    setupNetwork: (ctx) =>
      withStepError(ctx, async () => {
        const create = getHeld(ctx.targetId);

        create.timing.recordMs = Math.round(performance.now() - create.startedAtMs);

        // the slot's firewall is in place before anything can bring its tap up
        await deps.addSlot(create.imp.slot);
      }),
    copyDisk: (ctx) =>
      withStepError(ctx, async () => {
        const create = getHeld(ctx.targetId);

        const imp = await readHeldImp(create);

        await createDiskCopy(create, imp);
      }),
    boot: (ctx) =>
      withStepError(ctx, async () => {
        const create = getHeld(ctx.targetId);

        const imp = await readHeldImp(create);

        // the boot failed, and a restart came before the step could say so
        if (imp.state === 'error') {
          throw new Error(imp.error ?? 'the boot failed');
        }

        // any later state means that the imp booted, and a restart came before the step ended
        if (imp.state === 'creating') {
          await bootNewImp(create, imp, ctx.signal);
        }
      }),

    // A failed create leaves nothing of its imp, except that a failed boot leaves the imp in
    // `error` for a person to look into. A cancel or a refusal of memory never leaves the imp, so
    // the same create can run again.
    removeUnfinished: async (ctx) => {
      const create = ctx.targetId === null ? undefined : deps.held.get(ctx.targetId);

      if (create === undefined) {
        return;
      }

      const imp = await readHeldImp(create);
      const operation = await readOperation(deps.db, ctx.operationId);

      if (
        imp.state === 'error' &&
        !create.isDiskBroken &&
        operation?.ending !== 'cancelled' &&
        operation?.error?.code !== 'RAM_BUDGET_EXCEEDED' &&
        operation?.error?.code !== 'SERVICE_UNAVAILABLE'
      ) {
        return;
      }

      try {
        await deps.removeImp(imp);
      } catch (error) {
        const message = getErrorMessage(error);

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .warning('could not remove the imp of a failed create: {message}', { message });

        // the imp stays where a person can see it and remove it
        await deps.updateState(imp, {
          kind: 'failed',
          error: getFirstLine(message),
        });
      }
    },
  };
}

// The operation keeps the failure's code and the first line of its message, which is what an imp's
// row keeps of a failure too
async function withStepError(
  ctx: Readonly<StepContext<CreateParams>>,
  run: () => Promise<void>,
): Promise<undefined> {
  try {
    await run();
  } catch (error) {
    // a cancel or a stop of impd aborts the step, which is no failure of it
    if (!ctx.signal.aborted) {
      getImpdLogger('imps').warning('the create of imp {impId} failed: {error}', {
        impId: ctx.targetId,
        error: getErrorMessage(error),
      });
    }

    const code = error instanceof ImpdError ? String(error.code) : 'CREATE_FAILED';

    throw new OperationStepError(code, getFirstLine(getErrorMessage(error)), { cause: error });
  }
}

function getFirstLine(message: string): string {
  return message.split('\n')[0] ?? '';
}
