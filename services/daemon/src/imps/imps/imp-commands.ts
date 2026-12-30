import { formatImpRef, parseImpRef } from '@impz/api';
import type { Imp, ImpRef, UpdateResult } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { requireHeldClaim } from '../../core/claims/require-held-claim';
import { growNewDisk } from '../../core/create/grow-new-disk';
import { requireFreeName } from '../../core/create/require-free-name';
import type { CreateDiskSizing } from '../../core/create/types';
import { requireTransition } from '../../core/state/require-transition';
import { createImpTurns } from '../../core/turns/create-imp-turns';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { isHeldRecord } from '../../core/turns/is-held-record';
import type { HeldRecord } from '../../core/turns/types';
import type { Claim, ClaimToken } from '../../core/write-imp/claim';
import { listImps, removeImpRow } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { publishAfterCommit } from '../../platform/db/observe-imp-writes';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { ImpClaimColumns } from '../../platform/db/to-imp-claim';
import { isInventoryBuilder } from '../../platform/db/to-imp-claim';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildDiskTooSmallError } from '../../platform/errors/build-disk-too-small-error';
import {
  buildIdChangedError,
  buildInvalidStateError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isMemoryRefusal } from '../../vm/imps-contract/ram-budget-error';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { checkLiveness } from './check-liveness';
import { createMemoryForkedImp } from './create-memory-forked-imp';
import { MIB, growDiskFile, readFileBytes } from './grow-disk-file';
import { growStoppedFilesystem } from './grow-stopped-filesystem';
import type { ImpContext } from './imp-context';
import type { ImpPresenter, ImpUrls } from './imp-presenter';
import type { ImpVmOps } from './imp-vm-ops';
import { prepareNewImp } from './prepare-new-imp';
import type { CreateImpInput } from './prepare-new-imp';
import { releaseImpSlot } from './release-imp-slot';
import { removeImpFiles } from './remove-imp-files';
import { removeImpDisk, removeLockedImp, stopLockedImp, stopRemovedImp } from './remove-locked-imp';
import { updateImp } from './update-imp';
import type { ImpUpdate } from './update-imp';

interface DestroyOptions {
  readonly token?: ClaimToken;
  readonly builder?: ImpRecord;
  readonly sendTicketId?: string;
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
  readonly listImps: (include?: (imp: ImpRecord) => boolean, builders?: boolean) => Promise<Imp[]>;
  readonly repairImp: ImpTurns['repairImp'];
  readonly readImp: (name: ImpTarget) => Promise<Imp>;
  readonly listImpRecords: () => Promise<ImpRecord[]>;

  // the imp that an ID, a name or project/name names; undefined for text that is none of those
  readonly readImpRecord: (reference: string) => Promise<ImpRecord | undefined>;

  // the imp a caller's reference names, read once for the call that carries it
  readonly readImpRecordByRef: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly startImp: (name: ImpTarget) => Promise<Imp>;

  readonly stopImp: (name: ImpTarget, force?: boolean) => Promise<Imp>;
  readonly destroyImp: (name: ImpTarget, options?: DestroyOptions) => Promise<void>;

  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<void>;

  readonly readUrls: (name: ImpTarget) => Promise<ImpUrls>;

  readonly sleepImp: (name: ImpTarget, force?: boolean) => Promise<Imp>;

  readonly wakeImp: (name: ImpTarget, restartError?: boolean) => Promise<Imp>;

  readonly resizeDisk: (name: ImpTarget, diskMib: number) => Promise<Imp>;

  // A memory snapshot fixes the vCPU count, so it changes only while the imp
  // is stopped.
  readonly updateImp: (name: ImpTarget, change: ImpUpdate) => Promise<UpdateResult>;
}

interface ImpCommandParts {
  readonly encodeClaim: (claim: Claim) => ImpClaimColumns;
  readonly startGrow: (
    imp: HeldRecord,
    targetBytes: number,
    caller: ImpTarget['caller'],
  ) => Promise<ImpRecord>;
  readonly remove: (imp: HeldRecord, caller?: ImpTarget['caller']) => Promise<void>;
  readonly context: ImpContext;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
  readonly presenter: ImpPresenter;
}

export function createImpCommands(parts: ImpCommandParts): ImpCommands {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;
  const presenter = parts.presenter;
  const diskSizing = buildCreateDiskSizing(context);

  return {
    requireFreeName: (name, project, servicePorts) => {
      requireFreeName(context.config.https, name, project, servicePorts);
    },
    createImp: async (input) => {
      const received = performance.now();
      const claim = input.claim;

      invariant(claim?.ownerMay !== 'remove', 'An imp cannot be created only for removal.');

      invariant(
        claim?.ownerMay !== 'keep' || (input.start === false && input.memoryFork === undefined),
        'An imp under a keep claim must be created stopped.',
      );

      const columns = claim === undefined ? undefined : parts.encodeClaim(claim);

      const prepared = await prepareNewImp(context, input, columns);

      const held = prepared.image;
      const diskBytes = prepared.diskBytes;

      return turns.withNewImp(
        prepared.id,
        prepared.writeRecord,
        async (imp) => {
          if (input.priorityName !== undefined) {
            context.priorityNames.set(imp.id, input.priorityName);
          }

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

            await growNewDisk(diskSizing, imp, {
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
              kind: 'stopped',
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

            if (isMemoryRefusal(error)) {
              await requireHeldClaim(context.db, imp, 'remove');

              context.priorityNames.delete(imp.id);

              await releaseImpSlot(context, imp);
              await removeImpFiles(context, imp.id, []);

              await withImpTransaction(context.db, async (trx, at) => {
                await requireHeldClaim(trx, imp, 'remove');
                await removeImpRow(trx, imp.id, at);
              });
            }

            throw error;
          }
        },
        claim?.token,
      );
    },

    listImps: async (include, builders = false) => {
      turns.requireAdmission();

      const imps = await listImps(context.db);

      const selected = imps.filter(
        (imp) =>
          (imp.claim?.isHidden !== true || (builders && isInventoryBuilder(imp))) &&
          (include?.(imp) ?? true),
      );

      return presenter.readApiList(selected);
    },

    repairImp: turns.repairImp,
    readImp: async (name) => {
      const imp = await turns.readImpForView(name);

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

        const how = force ? 'forced' : 'asked';

        const stopped = await ops.stopImpVm(imp, how, { caller: name.caller });

        return presenter.readApi(stopped);
      }),

    destroyImp: async (name, options = {}) => {
      await turns.withImp(
        name,
        async (imp) => {
          if (options.id !== undefined && imp.id !== options.id) {
            throw buildIdChangedError(formatImpRef(imp), options.id);
          }

          // A delayed done can find the same ID back here, even in another move.
          if (options.sendTicketId !== undefined) {
            const ticket = await readOpenSendTicket(context.db, imp.id);

            if (
              toMoveClaim(imp.claim)?.key !== `gone/${options.sendTicketId}` ||
              ticket?.id !== options.sendTicketId ||
              ticket.outcome !== 'moved' ||
              ticket.done_requested_at === null
            ) {
              return;
            }
          }

          await parts.remove(imp, name.caller);
        },
        { removal: 'ordinary', ...(options.token !== undefined && { token: options.token }) },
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

        const how = force ? { how: 'forced' as const, caller: name.caller } : 'asked';

        const asleep = await ops.sleepImpVm(imp, how, 'requested');

        return presenter.readApi(asleep);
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
          return presenter.readApi(imp);
        }

        // The disk is sparse. Only admission checks the reserve, never replay.
        await context.diskBudget.requireRoom(0);

        const resized = await parts.startGrow(imp, diskBytes, name.caller);

        return presenter.readApi(resized);
      }),

    updateImp: (name, change) => updateImp({ context, turns, presenter }, name, change),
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

export function buildRemovalSteps(context: ImpContext, ops: Pick<ImpVmOps, 'holdSurvivor'>) {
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
    releaseSlot: (id: string, slot: number) => releaseImpSlot(context, { id, slot }),
    removeDisk: (id: string) => removeImpDisk(context, id),
    dropStage: context.disk.dropStage,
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
