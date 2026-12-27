import { formatImpRef, parseImpRef } from '@impz/api';
import type { Imp, ImpAttributes, ImpKind, ImpRef } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createImpTurns } from '../../core/turns/create-imp-turns';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { isHeldRecord } from '../../core/turns/is-held-record';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { isStagedFor } from '../../platform/db/is-staged-for';
import { listImps, removeImp, updateImpDisk } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireTransition } from '../../platform/db/require-transition';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import {
  buildIdChangedError,
  buildInvalidStateError,
} from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isRamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { checkLiveness } from './check-liveness';
import { createMemoryForkedImp } from './create-memory-forked-imp';
import { MIB, buildDiskTooSmallError, growDiskFile } from './grow-disk-file';
import { growNewDisk } from './grow-new-disk';
import { growStoppedFilesystem } from './grow-stopped-filesystem';
import type { ImpContext } from './imp-context';
import type { ImpLeases } from './imp-leases';
import type { ImpPresenter, ImpUrls } from './imp-presenter';
import type { ImpVmOps } from './imp-vm-ops';
import { prepareNewImp } from './prepare-new-imp';
import type { CreateImpInput } from './prepare-new-imp';
import { releaseImpSlot } from './release-imp-slot';
import { removeImpFiles } from './remove-imp-files';
import { removeImpDisk, removeLockedImp, stopRemovedImp } from './remove-locked-imp';
import { requireFreeName } from './require-free-name';
import { updateImp } from './update-imp';
import type { ImpUpdate } from './update-imp';

interface DestroyOptions {
  readonly isMove?: boolean;
  readonly id?: string | undefined;
}

export interface ImpCommands {
  readonly createImp: (input: CreateImpInput) => Promise<Imp>;

  // refuses a name that clashes with the API host, before anything is written
  readonly requireFreeName: (
    name: string,
    project?: string | null,
    servicePorts?: ServicePorts,
  ) => void;
  readonly listImps: (include?: (imp: ImpRecord) => boolean) => Promise<Imp[]>;
  readonly readImp: (name: ImpTarget) => Promise<Imp>;
  readonly listImpRecords: () => Promise<ImpRecord[]>;

  // the imp that an ID, a name or project/name names; undefined for text that is none of those
  readonly readImpRecord: (reference: string) => Promise<ImpRecord | undefined>;

  // the imp a caller's reference names, read once for the call that carries it
  readonly readImpRecordByRef: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly startImp: (name: ImpTarget) => Promise<Imp>;

  readonly stopImp: (name: ImpTarget, force?: boolean) => Promise<Imp>;
  readonly destroyImp: (name: ImpTarget, options?: DestroyOptions) => Promise<void>;

  readonly destroyImpId: (id: string, kind?: ImpKind) => Promise<void>;

  // Destroys the imp only if, under its turns, it is still the staged copy of the ticket given
  readonly destroyStagedImp: (id: string, moveTicketId: string | null) => Promise<void>;
  readonly readUrls: (name: ImpTarget) => Promise<ImpUrls>;

  readonly sleepImp: (name: ImpTarget, force?: boolean) => Promise<Imp>;

  readonly wakeImp: (name: ImpTarget, restartError?: boolean) => Promise<Imp>;

  readonly resizeDisk: (name: ImpTarget, diskMib: number) => Promise<Imp>;

  // A memory snapshot fixes the vCPU count, so it changes only while the imp
  // is stopped.
  readonly updateImp: (name: ImpTarget, change: ImpUpdate, approved: ImpAttributes) => Promise<Imp>;
}

interface ImpCommandParts {
  readonly removeParked: (imp: HeldRecord) => Promise<void>;
  readonly context: ImpContext;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
  readonly presenter: ImpPresenter;
  readonly leases: Pick<ImpLeases, 'requireUnleased' | 'endForcedLeases'>;
}

export function createImpCommands(parts: ImpCommandParts): ImpCommands {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;
  const presenter = parts.presenter;
  const leases = parts.leases;

  return {
    requireFreeName: (name, project, servicePorts) => {
      requireFreeName(context.config.https, name, project, servicePorts);
    },
    createImp: async (input) => {
      const received = performance.now();

      const prepared = await prepareNewImp(context, input);

      const held = prepared.image;
      const diskBytes = prepared.diskBytes;

      return turns.withNewImp(prepared.id, prepared.writeRecord, async (imp) => {
        if (input.priorityName !== undefined) {
          context.priorityNames.set(imp.id, input.priorityName);
        }

        context.sessionLogs.admitImp(imp.id);

        const started = performance.now();
        const recordMs = Math.round(started - received);

        try {
          // The slot's firewall is in place before anything can bring its tap up.
          await context.egress.addSlot(imp.slot);

          // A warm move's guest knows its gateway by the slot's MAC, and a tap that a failed
          // destroy left in the slot may have another MAC. A lease would have kept the slot taken.
          if (input.slot !== undefined) {
            await context.guestNetwork.removeStrayTap(imp.slot);
          }
        } catch (error) {
          await ops.writeFailure(imp, error);

          throw error;
        }

        if (input.memoryFork !== undefined) {
          return createMemoryForkedImp({
            context,
            presenter,
            imp,
            memoryFork: input.memoryFork,
            isDiskGrowPending: input.isDiskGrowPending === true,
            releaseSlot: () => releaseImpSlot(context, imp),
            removeFiles: () => removeImpFiles(context, imp.id, []),
          });
        }

        const timing = { cloneMs: 0, sizeMs: 0 };

        const createDiskCopy = async () => {
          await (
            input.prepareDisk ??
            ((impId) => {
              invariant(held !== null, 'an imp of an absent image brings its own disk');

              return context.storage.createImpDisk(impId, {
                kind: 'artifact',
                key: held.storageKey,
              });
            })
          )(imp.id);

          timing.cloneMs = Math.round(performance.now() - started);

          getImpdLogger('imps')
            .with({ imp: imp.name })
            .info('disk cloned in {cloneMs}ms', {
              cloneMs: String(timing.cloneMs),
            });
        };

        const sizeNewDisk = async () => {
          const sizeStarted = performance.now();

          await growNewDisk(context, imp, {
            diskBytes,
            isGrowPending: input.isDiskGrowPending === true,
          });

          timing.sizeMs = Math.round(performance.now() - sizeStarted);
        };

        const setupNewDisk = async () => {
          await createDiskCopy();
          await sizeNewDisk();
        };

        if (input.start === false) {
          try {
            await setupNewDisk();
          } catch (error) {
            await ops.writeFailure(imp, error);

            throw error;
          }

          const stopped = await ops.updateState(imp, {
            reason: 'stopped',
            state: 'stopped',
          });

          return presenter.readApi(stopped);
        }

        // A ZFS disk is a mount, which a jail prepared before the clone never sees.
        try {
          await createDiskCopy();
        } catch (error) {
          await ops.writeFailure(imp, error);

          throw error;
        }

        const sizing = sizeNewDisk();

        ignoreRejection(sizing, 'the boot and the catch below read the same promise');

        try {
          const bootStarted = performance.now();

          const running = await ops.startNewImpVm(imp, sizing);

          const bootMs = Math.round(performance.now() - bootStarted);

          const presented = await presenter.readApi(running);

          const totalMs = Math.round(performance.now() - received);

          getImpdLogger('imps')
            .with({ imp: imp.name })
            .info(
              'created in {totalMs}ms record={recordMs}ms clone={cloneMs}ms size={sizeMs}ms boot={bootMs}ms',
              {
                totalMs: String(totalMs),
                recordMs: String(recordMs),
                cloneMs: String(timing.cloneMs),
                sizeMs: String(timing.sizeMs),
                bootMs: String(bootMs),
              },
            );

          return presented;
        } catch (error) {
          await Promise.allSettled([sizing]);

          if (isRamBudgetError(error)) {
            context.priorityNames.delete(imp.id);

            await releaseImpSlot(context, imp);
            await removeImpFiles(context, imp.id, []);
            await removeImp(context.db, imp.id);
          }

          throw error;
        }
      });
    },

    listImps: async (include) => {
      const imps = await listImps(context.db);

      const fresh = await Promise.all(
        imps.map((imp) =>
          checkLiveness(context, imp, !turns.isTaken(imp.id), turns.invalidateRead),
        ),
      );

      const selected = include ? fresh.filter((imp) => include(imp)) : fresh;

      return presenter.readApiList(selected);
    },

    readImp: async (name) => {
      const imp = await turns.findImp(name);

      return presenter.readApi(imp);
    },

    listImpRecords: () => listImps(context.db),
    readImpRecord: (reference) => {
      const ref = parseImpRef(reference);

      return ref === null ? Promise.resolve(undefined) : readImpByRef(context.db, ref);
    },
    readImpRecordByRef: (ref) => readImpByRef(context.db, ref),

    startImp: (name) =>
      turns.withImp(name, async (imp) => {
        const running = await ops.requireRunningImp(imp);

        return presenter.readApi(running);
      }),

    stopImp: (name, force = false) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'stopped') {
          return presenter.readApi(imp);
        }

        if (imp.state === 'creating') {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'error'], 'stop');
        }

        requireTransition(imp.state, 'stopped', 'stop');

        await leases.requireUnleased(imp, force);

        const stopped = await ops.stopImpVm(imp);

        const after =
          force && stopped.state === 'stopped' ? await leases.endForcedLeases(stopped) : stopped;

        return presenter.readApi(after);
      }),

    destroyImp: async (name, options = {}) => {
      await turns.withImp(
        name,
        (imp) => {
          if (options.id !== undefined && imp.id !== options.id) {
            throw buildIdChangedError(formatImpRef(imp), options.id);
          }

          return parts.removeParked(imp);
        },
        { ...options, isRemoval: true },
      );
    },

    destroyImpId: async (id, kind) => {
      await turns.withImpId(id, async (imp) => {
        if (imp !== undefined && (kind === undefined || imp.kind === kind)) {
          await removeLockedImp(context, imp);
        }
      });
    },

    destroyStagedImp: async (id, moveTicketId) => {
      await turns.withImpId(
        id,
        async (imp) => {
          if (isStagedFor(imp, moveTicketId)) {
            await removeLockedImp(context, imp);
          }
        },
        { isMove: true },
      );
    },

    readUrls: async (name) => {
      const imp = await turns.findImp(name);

      return presenter.readUrls(imp);
    },

    sleepImp: (name, force = false) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'sleeping') {
          return presenter.readApi(imp);
        }

        requireTransition(imp.state, 'sleeping', 'sleep');

        await leases.requireUnleased(imp, force);

        const asleep = await ops.sleepImpVm(imp, 'requested');

        const after =
          force && asleep.state === 'sleeping' ? await leases.endForcedLeases(asleep) : asleep;

        return presenter.readApi(after);
      }),

    wakeImp: (name, restartError = true) =>
      turns.withImp(name, async (imp) => {
        if (imp.state === 'error' && !restartError) {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'stopped'], 'wake');
        }

        const running = await ops.requireRunningImp(imp);

        return presenter.readApi(running);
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

        const diskBytes = diskMib * MIB;

        if (diskBytes < imp.diskBytes) {
          throw buildDiskTooSmallError(diskBytes, imp.diskBytes, 'the disk now; a disk only grows');
        }

        if (diskBytes === imp.diskBytes) {
          return presenter.readApi(imp);
        }

        const paths = context.findPaths(imp.id);

        // The disk file is sparse, so the grow needs only room past the reserve.
        await context.diskBudget.requireRoom(0);

        growDiskFile(paths.disk, diskBytes);

        const updated = await updateImpDisk(context.db, imp.id, {
          diskBytes,
          isGrowPending: imp.state === 'sleeping',
        });

        const grown = toHeldRecord(imp, updated);

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('disk grown to {diskMib} MiB', { diskMib: String(diskMib) });

        if (grown.vmId === null && grown.state !== 'sleeping') {
          await growStoppedFilesystem(context, imp.name, paths.disk);
        }

        if (grown.state !== 'running') {
          return presenter.readApi(grown);
        }

        const resized = await ops.growGuestDisk(grown);

        return presenter.readApi(resized);
      }),

    updateImp: (name, change, approved) =>
      updateImp({ context, turns, presenter }, name, change, approved),
  };
}

export function wireImpTurns(context: ImpContext) {
  return createImpTurns(context, (imp, canRepair, invalidate) =>
    checkLiveness(context, imp, canRepair, invalidate),
  );
}

export function buildRemovalSteps(context: ImpContext, ops: Pick<ImpVmOps, 'holdSurvivor'>) {
  return {
    db: context.db,
    now: context.now,
    listParked: context.listParked,
    isHeldRecord,
    removeOrdinary: (imp: HeldRecord) => removeLockedImp(context, imp),
    stop: (id: string, vmIds: readonly string[]) => stopRemovedImp(context, id, vmIds),
    releaseSlot: (id: string, slot: number) => releaseImpSlot(context, { id, slot }),
    removeDisk: (id: string) => removeImpDisk(context, id),
    probeSurvivor: async (source: ImpRecord) => {
      invariant(source.vmId !== null);

      context.cgroups.apply(source.id, source.cpu);

      const phase = await context.vms.readVmPhase(buildFirecrackerHandle(source.vmId));

      if (phase === 'running') {
        return false;
      }

      ops.holdSurvivor(source);

      return true;
    },
    findAdoptedVmId: (id: string) => context.adoptedHandles.get(id)?.vmId,
  };
}
