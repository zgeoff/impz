import { formatImpRef, parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import { requireHeldClaim } from '../../core/claims/require-held-claim';
import { requireFreeName } from '../../core/create/require-free-name';
import type { CreateDiskSizing } from '../../core/create/types';
import { checkLiveness } from '../../core/life/match/check-liveness';
import { requireTransition } from '../../core/state/require-transition';
import { isRefused } from '../../core/tables/refused';
import { createImpTurns } from '../../core/turns/create-imp-turns';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { isHeldRecord } from '../../core/turns/is-held-record';
import type { HeldRecord } from '../../core/turns/types';
import type { CheckedTarget, WorkCaller } from '../../core/write-imp/ask';
import { buildWorkCaller } from '../../core/write-imp/build-work-caller';
import type { ClaimToken } from '../../core/write-imp/claim';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { publishAfterCommit } from '../../platform/db/observe-imp-writes';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildDiskTooSmallError } from '../../platform/errors/build-disk-too-small-error';
import {
  buildIdChangedError,
  buildInvalidStateError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { MIB, growDiskFile, readFileBytes } from './grow-disk-file';
import { growStoppedFilesystem } from './grow-stopped-filesystem';
import type { ImpContext } from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { removeImpDisk, removeLockedImp, stopLockedImp, stopRemovedImp } from './remove-locked-imp';
import { updateImp } from './update-imp';
import type { ImpUpdate, UpdatedImp } from './update-imp';

interface DestroyOptions {
  readonly id?: string | undefined;
}

export interface ImpCommands {
  // refuses a name that clashes with the API host, before anything is written
  readonly requireFreeName: (
    name: string,
    project?: string | null,
    servicePorts?: ServicePorts,
  ) => void;
  readonly listImps: (include?: (imp: ImpRecord) => boolean) => Promise<ImpRecord[]>;
  readonly repairImp: ImpTurns['repairImp'];

  // repairs the state of the imp first, from its VM
  readonly readImp: ImpTurns['readImpForView'];
  readonly listImpRecords: () => Promise<ImpRecord[]>;

  // the imp that an ID, a name or project/name names; undefined for text that is none of those
  readonly readImpRecord: (reference: string) => Promise<ImpRecord | undefined>;

  // the imp a caller's reference names, read once for the call that carries it
  readonly readImpRecordByRef: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly startImp: (name: CheckedTarget) => Promise<ImpRecord>;

  readonly stopImp: (name: CheckedTarget, force?: boolean) => Promise<ImpRecord>;
  readonly destroyImp: (name: CheckedTarget, options?: DestroyOptions) => Promise<void>;

  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<void>;

  readonly sleepImp: (name: CheckedTarget, force?: boolean) => Promise<ImpRecord>;

  readonly wakeImp: (name: CheckedTarget, restartError?: boolean) => Promise<ImpRecord>;

  readonly resizeDisk: (name: CheckedTarget, diskMib: number) => Promise<ImpRecord>;

  // A memory snapshot fixes the vCPU count, so it changes only while the imp
  // is stopped.
  readonly updateImp: (
    name: Parameters<typeof updateImp>[1],
    change: ImpUpdate,
  ) => Promise<UpdatedImp>;
}

interface ImpCommandParts {
  readonly startGrow: (
    imp: HeldRecord,
    targetBytes: number,
    caller: WorkCaller | undefined,
  ) => Promise<ImpRecord>;
  readonly remove: (imp: HeldRecord, caller?: WorkCaller) => Promise<void>;
  readonly context: ImpContext;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
}

export function createImpCommands(parts: ImpCommandParts): ImpCommands {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;

  return {
    requireFreeName: (name, project, servicePorts) => {
      requireFreeName(context.config.https, name, project, servicePorts);
    },
    listImps: async (include) => {
      turns.requireAdmission();

      const imps = await listImps(context.db);

      return imps.filter((imp) => imp.claim?.isHidden !== true && (include?.(imp) ?? true));
    },

    repairImp: turns.repairImp,
    readImp: turns.readImpForView,

    listImpRecords: () => listImps(context.db),
    readImpRecord: (reference) => {
      const ref = parseImpRef(reference);

      return ref === null ? Promise.resolve(undefined) : readImpByRef(context.db, ref);
    },
    readImpRecordByRef: (ref) => readImpByRef(context.db, ref),

    startImp: (name) => turns.withImp(name, ops.requireRunningImp),

    stopImp: (name, force = false) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'stopped') {
          return imp;
        }

        if (imp.state === 'creating') {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'error'], 'stop');
        }

        requireTransition(imp.state, 'stopped', 'stop');

        const how = force ? 'forced' : 'asked';
        const caller = buildWorkCaller(context, name, imp);

        const stopped = await ops.stopImpVm(imp, how, { caller });

        return stopped;
      }),

    destroyImp: async (name, options = {}) => {
      await turns.withImp(
        name,
        async (imp) => {
          if (options.id !== undefined && imp.id !== options.id) {
            throw buildIdChangedError(formatImpRef(imp), options.id);
          }

          await parts.remove(imp, buildWorkCaller(context, name, imp));
        },
        { removal: 'ordinary' },
      );
    },

    destroyImpId: async (id, token) => {
      await turns.withImpId(
        id,
        async (imp) => {
          if (imp !== undefined) {
            await parts.remove(imp);
          }
        },
        { removal: 'internal', ...(token !== undefined && { token }) },
      );
    },

    sleepImp: (name, force = false) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'sleeping') {
          return imp;
        }

        requireTransition(imp.state, 'sleeping', 'sleep');

        const how = force
          ? { how: 'forced' as const, caller: buildWorkCaller(context, name, imp) }
          : 'asked';

        const asleep = await ops.sleepImpVm(imp, how, 'requested');

        invariant(!isRefused(asleep));

        return asleep;
      }),

    wakeImp: (name, restartError = true) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'error' && !restartError) {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'stopped'], 'wake');
        }

        const running = await ops.requireRunningImp(imp);

        return running;
      }),

    resizeDisk: (name, diskMib) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'creating') {
          throw buildInvalidStateError(
            imp.state,
            ['running', 'sleeping', 'stopped', 'error'],
            'resize',
          );
        }

        if (imp.state !== 'running' && imp.vmId !== null) {
          throw new ImpdError('VM_ALIVE', {
            message: 'Stop the surviving VM before resizing its disk.',
          });
        }

        const diskBytes = diskMib * MIB;

        if (!Number.isSafeInteger(diskBytes)) {
          throw new ImpdError('BAD_REQUEST', { message: 'The requested disk size is too large.' });
        }

        if (diskBytes < imp.diskBytes) {
          throw buildDiskTooSmallError(diskBytes, imp.diskBytes, 'the disk now; a disk only grows');
        }

        if (diskBytes === imp.diskBytes) {
          return imp;
        }

        // The disk is sparse. Only admission checks the reserve, never replay.
        await context.diskBudget.requireRoom(0);

        return parts.startGrow(imp, diskBytes, buildWorkCaller(context, name, imp));
      }),

    updateImp: (name, change) => updateImp({ context, turns }, name, change),
  };
}

export function fitHostDisk(context: ImpContext, imp: HeldRecord): Promise<boolean | 'skipped'> {
  try {
    if (!context.vms.probeDiskFree(imp.id)) {
      return Promise.resolve('skipped');
    }
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('cannot confirm that the disk is free: {error}', { error: String(error) });

    return Promise.resolve('skipped');
  }

  return growStoppedFilesystem(context, imp.name, context.findPaths(imp.id).disk);
}

export function buildCreateCalls(context: ImpContext) {
  return {
    diskSizing: buildCreateDiskSizing(context),
    clearDisk: async (imp: HeldRecord) => {
      await stopLockedImp(context, imp);

      await context.storage.removeImpDisk(imp.id, []);
    },
    removeImp: (imp: HeldRecord) => removeLockedImp(context, imp),
  };
}

function buildCreateDiskSizing(context: ImpContext): CreateDiskSizing {
  return {
    db: context.db,
    readCloneBytes: (id) => readFileBytes(context.findPaths(id).disk),
    growDiskFile: (id, bytes) => growDiskFile(context.disk, id, bytes),
    fitFilesystem: (imp) =>
      growStoppedFilesystem(context, imp.name, context.findPaths(imp.id).disk),
  };
}

export function wireImpTurns(context: ImpContext) {
  return createImpTurns(context, (imp) => checkLiveness(context, imp));
}

export function buildRemovalSteps(context: ImpContext) {
  return {
    db: context.db,
    now: context.now,
    listParked: context.listParked,
    isHeldRecord,
    requireClaim: (trx: ImpQueries, imp: HeldRecord) => requireHeldClaim(trx, imp, 'remove'),
    stop: stopRemovedImp.bind(null, context),
    writeStopped: (trx: ImpTransaction, vmIDs: readonly string[]) => {
      publishAfterCommit(trx, () => {
        vmIDs.forEach((vmID) => {
          context.admission.release(vmID);
        });
      });

      return Promise.resolve();
    },
    leaveSlot: context.guestNetwork.leaveSlot,
    removeDisk: (id: string) => removeImpDisk(context, id),
    dropStage: context.disk.dropStage,
    findAdoptedVmId: (id: string) => context.adoptedHandles.get(id)?.vmId,
  };
}
