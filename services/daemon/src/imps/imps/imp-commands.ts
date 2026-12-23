import { rmSync } from 'node:fs';
import { formatImpRef, parseImpRef } from '@impz/api';
import type { EgressPolicy, Imp, ImpAttributes, ImpKind, ImpRef, PrincipalId } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import {
  listCheckpoints,
  listKeptCheckpoints,
  readCheckpointDetails,
} from '../../platform/db/checkpoint-record';
import type { ImageRecord } from '../../platform/db/create-image';
import type { AbsentImage } from '../../platform/db/image-record';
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
import type { Principal } from '../../platform/principal/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isRamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import { resolveMaxMemoryMib } from '../../vm/runtime';
import type { RemovedCheckpoint } from '../../vm/storage/storage-backend';
import { checkLiveness } from './check-liveness';
import { createImpRecord } from './create-imp-record';
import { createMemoryForkedImp } from './create-memory-forked-imp';
import { findImpHandle } from './find-imp-handle';
import { MIB, buildDiskTooSmallError, growDiskFile, readFileBytes } from './grow-disk-file';
import type { ImpContext, ImpGuest, ImpHost, ImpVms } from './imp-context';
import type { ImpLeases } from './imp-leases';
import { toLockedImp } from './imp-lock';
import type { ImpLock, LockedImp } from './imp-lock';
import type { ImpPresenter, ImpUrls } from './imp-presenter';
import type { ImpVmOps } from './imp-vm-ops';
import { requireFreeName } from './require-free-name';
import { requireProjectImpName } from './require-project-imp-name';
import { resolveDiskBytes } from './resolve-disk-bytes';
import { updateImp } from './update-imp';
import type { ImpUpdate } from './update-imp';

interface CreateImpInput {
  readonly name?: string | undefined;

  // an absent image only with `prepareDisk`, which brings the whole disk
  readonly image: ImageRecord | AbsentImage;
  readonly vcpus?: number | undefined;
  readonly memoryMib?: number | undefined;

  readonly maxMemoryMib?: number | undefined;
  readonly httpPort?: number | undefined;
  readonly policy?: EgressPolicy | undefined;
  readonly cpuLimit?: number | null | undefined;
  readonly cpuWeight?: number | undefined;

  readonly networkIds?: readonly string[] | undefined;

  readonly diskMib?: number | undefined;

  readonly prepareDisk?: (impId: string) => Promise<void>;
  readonly isRoomHeld?: boolean;

  // Makes the imp from a running imp's memory and disk instead of a disk copy and a boot, under the
  // new imp's lock. The imp ends asleep, or the call removes it again.
  readonly memoryFork?: (imp: LockedImp) => Promise<void>;

  readonly imageDigest?: string;

  // the artifact whose files the imp's disk is cloned from, when it is not the image's own
  readonly imageArtifactId?: string | null;

  // more artifacts the imp holds from its first moment, such as the checkpoint a fork reads
  readonly holdArtifactIds?: readonly string[];

  readonly start?: boolean;

  readonly isIdentityResetPending?: boolean;

  readonly isBackedUp?: boolean | undefined;

  readonly id?: string;
  readonly moveTicketId?: string;
  readonly slot?: number;
  readonly isDiskGrowPending?: boolean;

  readonly kind?: ImpKind;
  readonly priorityName?: string;

  readonly owner?: PrincipalId | null;

  // the principal behind a call that makes the imp; the transaction that writes the imp's row
  // checks its credential first
  readonly caller?: Readonly<Principal>;

  // the imp a fork copies; that transaction also checks that the caller may still fork it
  readonly forkedFrom?: Readonly<ImpAttributes>;
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;

  // the ports of the services that a copied disk brings, each with an address of its own
  readonly servicePorts?: ServicePorts | undefined;
}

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
  readonly listImps: () => Promise<Imp[]>;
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

  // Destroys the imp only if, under its lock, it is still the staged copy of the ticket given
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
  readonly context: ImpContext;
  readonly lock: ImpLock;
  readonly ops: ImpVmOps;
  readonly presenter: ImpPresenter;
  readonly leases: Pick<ImpLeases, 'requireUnleased' | 'endForcedLeases'>;
}

export function createImpCommands(parts: ImpCommandParts): ImpCommands {
  const context = parts.context;
  const lock = parts.lock;
  const ops = parts.ops;
  const presenter = parts.presenter;
  const leases = parts.leases;

  // The lease's drains clear the slot's per-slot state. An imp that never booted holds no lease,
  // and only the egress state of its slot is left to clear.
  const releaseImpSlot = async (imp: Pick<LockedImp, 'id' | 'slot'>): Promise<void> => {
    const lease = await context.guestNetwork.readImpLease(imp.id);

    if (lease === null) {
      await context.egress.releaseSlot(imp.slot);

      return;
    }

    await context.guestNetwork.releaseSlot(lease);
  };

  const removeLockedImp = async (imp: LockedImp): Promise<void> => {
    await context.memoryWarm?.stop(imp.id, 'destroyed');

    const handle = findImpHandle(imp);

    if (handle !== null) {
      await context.vms.stopVm(handle, { isGraceful: false });
    }

    // A jail mount would keep a ZFS disk busy, so the jail goes before the disk, whether or not the
    // row held a VM: an earlier removal may have failed.
    await context.vms.removeJail(imp.id);
    await context.cgroups.remove(imp.id);

    await releaseImpSlot(imp);

    const checkpoints = await listCheckpoints(context.db, imp.id);
    const held = await readCheckpointDetails(context.db, checkpoints);

    // a pin may keep a checkpoint that the imp let go, which is still a folder under the imp
    const kept = await listKeptCheckpoints(context.db, imp.id);

    const details = [...held, ...kept];

    // a checkpoint of a migrated key is a snapshot or a folder under the imp, and goes with it
    // unless a pin keeps it
    await removeImpFiles(
      context,
      imp.id,
      details.map((detail) => ({
        id: detail.checkpoint.id,
        key: detail.checkpoint.storageKey,
        isPinned: detail.isPinned,
      })),
    );

    context.admission.release(imp.id);
    context.priorityNames.delete(imp.id);

    await removeImp(context.db, imp.id);
  };

  return {
    requireFreeName: (name, project, servicePorts) => {
      requireFreeName(context.config.https, name, project, servicePorts);
    },
    createImp: async (input) => {
      const received = performance.now();
      const image = input.image;
      const held = 'kind' in image ? null : image;

      if (input.name !== undefined) {
        requireProjectImpName(input.name, input.project ?? null);
      }

      requireFreeName(context.config.https, input.name, input.project ?? null, input.servicePorts);
      requireGuestArch(`image ${image.name}`, image.arch, context.config.guestArch);

      if (input.policy !== undefined) {
        context.egress.requirePolicy(input.policy);
      }

      const diskBytes = await resolveDiskBytes(context, input, held);

      const memoryMib = input.memoryMib ?? context.config.defaultMemoryMib;
      const maxMemoryMib = resolveMaxMemoryMib(memoryMib, input.maxMemoryMib);
      const id = input.id ?? Bun.randomUUIDv7();

      // A template's disk holds its source's machine-id and SSH host keys.
      const isIdentityResetPending =
        input.isIdentityResetPending ?? (held?.source === 'imp' && input.prepareDisk === undefined);

      const writeRecord = () =>
        createImpRecord(
          context,
          id,
          { ...input, memoryMib, maxMemoryMib, diskBytes, isIdentityResetPending },
          image,
        );

      // A release that a failed drain left unfinished holds the slot. Finish it through the
      // release path, so the drains run before the slot is reused; a failure refuses the create.
      if (input.slot !== undefined) {
        const retiring = await context.guestNetwork.listRetiringLeases();

        const unfinished = retiring.find((lease) => lease.slot === input.slot);

        if (unfinished !== undefined) {
          await context.guestNetwork.releaseSlot(unfinished);
        }
      }

      await (input.isRoomHeld === true ? undefined : context.diskBudget.requireRoom(0));

      return lock.withNewImp(id, writeRecord, async (imp) => {
        const paths = context.findPaths(imp.id);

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
            releaseSlot: () => releaseImpSlot(imp),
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

        const growNewDisk = async () => {
          const sizeStarted = performance.now();
          const cloneBytes = readFileBytes(paths.disk);
          const sizedBytes = growDiskFile(paths.disk, diskBytes ?? 0);

          if (sizedBytes > cloneBytes) {
            await growStoppedFilesystem(context, imp.name, paths.disk);
          }

          const sized = await updateImpDisk(context.db, imp.id, {
            diskBytes: sizedBytes,
            isGrowPending: input.isDiskGrowPending === true,
          });

          timing.sizeMs = Math.round(performance.now() - sizeStarted);

          return sized;
        };

        const setupNewDisk = async () => {
          await createDiskCopy();

          return growNewDisk();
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

        const sizing = growNewDisk();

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

            await releaseImpSlot(imp);
            await removeImpFiles(context, imp.id, []);
            await removeImp(context.db, imp.id);
          }

          throw error;
        }
      });
    },

    listImps: async () => {
      const imps = await listImps(context.db);

      const fresh = await Promise.all(
        imps.map((imp) => checkLiveness(context, imp, !lock.isLocked(imp.id))),
      );

      return presenter.readApiList(fresh);
    },

    readImp: async (name) => {
      const imp = await lock.findImp(name);

      return presenter.readApi(imp);
    },

    listImpRecords: () => listImps(context.db),
    readImpRecord: (reference) => {
      const ref = parseImpRef(reference);

      return ref === null ? Promise.resolve(undefined) : readImpByRef(context.db, ref);
    },
    readImpRecordByRef: (ref) => readImpByRef(context.db, ref),

    startImp: (name) =>
      lock.withImp(name, async (imp) => {
        const running = await ops.requireRunningImp(imp);

        return presenter.readApi(running);
      }),

    stopImp: (name, force = false) =>
      lock.withImp(name, async (imp) => {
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
      await lock.withImp(
        name,
        async (imp) => {
          if (options.id !== undefined && imp.id !== options.id) {
            throw buildIdChangedError(formatImpRef(imp), options.id);
          }

          await removeLockedImp(imp);
        },
        options,
      );
    },

    destroyImpId: async (id, kind) => {
      await lock.withImpId(id, async (imp) => {
        if (imp !== undefined && (kind === undefined || imp.kind === kind)) {
          await removeLockedImp(imp);
        }
      });
    },

    destroyStagedImp: async (id, moveTicketId) => {
      await lock.withImpId(
        id,
        async (imp) => {
          if (isStagedFor(imp, moveTicketId)) {
            await removeLockedImp(imp);
          }
        },
        { isMove: true },
      );
    },

    readUrls: async (name) => {
      const imp = await lock.findImp(name);

      return presenter.readUrls(imp);
    },

    sleepImp: (name, force = false) =>
      lock.withImp(name, async (imp) => {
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
      lock.withImp(name, async (imp) => {
        if (imp.state === 'error' && !restartError) {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'stopped'], 'wake');
        }

        const running = await ops.requireRunningImp(imp);

        return presenter.readApi(running);
      }),

    resizeDisk: (name, diskMib) =>
      lock.withImp(name, async (imp) => {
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

        const grown = toLockedImp(imp, updated);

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
      updateImp({ context, lock, presenter }, name, change, approved),
  };
}

// On ZFS a dataset is mounted inside the imp's directory and rm -r fails on it,
// so the storage backend removes the disk first.
async function removeImpFiles(
  context: ImpVms & ImpGuest,
  impId: string,
  checkpoints: readonly RemovedCheckpoint[],
): Promise<void> {
  const paths = context.findPaths(impId);

  context.sessionLogs.forgetImp(impId);

  await context.sessionLogs.waitForCloses(impId);
  await context.storage.removeImpDisk(impId, checkpoints);

  rmSync(paths.directory, { recursive: true, force: true });
  rmSync(paths.snapshotDir, { recursive: true, force: true });
}

async function growStoppedFilesystem(context: ImpHost & ImpVms, name: string, disk: string) {
  try {
    const isGrown = await context.growFilesystem(disk);

    if (!isGrown) {
      getImpdLogger('imps')
        .with({ imp: name })
        .info('the filesystem was not unmounted cleanly; its boot grows it');
    }
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: name })
      .warning('the host could not grow the filesystem: {error}', {
        error: getErrorMessage(error),
      });
  }
}
