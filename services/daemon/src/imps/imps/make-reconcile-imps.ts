import { readOpenOperations } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { measureImpDisk } from '../../core/life/grow/measure-imp-disk';
import { RESTART_KIND } from '../../core/life/restart/create-restart-operation';
import { RESTORE_KIND } from '../../core/life/restore/create-restore-operation';
import { commitImpFact } from '../../core/state/write-imp-fact';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import type { HeldRecord } from '../../core/turns/types';
import { writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { listImps, readMemoryForkPendingIds } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { REMOVE_KIND } from '../../platform/db/read-open-removals';
import { isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { sendPing } from '../../vm/agent-client/send-agent-request';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { readBootedVmIds } from '../../vm/runtime/read-booted-vm-ids';
import { readHeldVmIds } from '../../vm/runtime/read-held-vm-ids';
import { readOpenForks } from '../../vm/runtime/read-open-forks';
import { readOpenSleeps } from '../../vm/runtime/read-open-sleeps';
import { readOpenWakes } from '../../vm/runtime/read-open-wakes';
import { removeLegacyVmPids } from '../../vm/runtime/remove-legacy-vm-pids';
import { checkAdoptedMergeFlag } from './check-merge-flag';
import { createVmReconciler } from './create-vm-reconciler';
import { dialImpAgent } from './dial-imp-agent';
import { findImpHandle } from './find-imp-handle';
import type {
  ImpClock,
  ImpDisk,
  ImpGuest,
  ImpHost,
  ImpMemory,
  ImpNetwork,
  ImpVms,
} from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { readOpenCreateImps } from './read-open-create-imps';
import { startCounting } from './read-running-imp-usage';
import { resumeSlotLeases } from './resume-slot-leases';

interface ReconcileParts {
  readonly removeFailedFork: (imp: HeldRecord) => Promise<void>;
  readonly context: ImpHost &
    ImpClock &
    ImpVms &
    ImpMemory &
    ImpGuest &
    ImpNetwork &
    Pick<ImpDisk, 'sleepMemory'>;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
}

export function makeReconcileImps(parts: ReconcileParts) {
  const context = parts.context;
  const turns = parts.turns;
  const ops = parts.ops;
  const reconciler = createVmReconciler(context, ops, turns);

  const setAdoptedMemoryLimit = async (imp: HeldRecord, handle: VmHandle): Promise<void> => {
    if (imp.maxMemoryMib <= imp.memoryMib || context.vms.hotplug === null) {
      return;
    }

    const memory = await toSettledResult(context.vms.hotplug.readGuestMemory(handle));

    const pluggedMib =
      memory.status === 'fulfilled'
        ? Math.max(memory.value.pluggedMib, memory.value.requestedMib)
        : imp.maxMemoryMib - imp.memoryMib;

    context.host.memoryLimit?.setGuestMib(imp.id, imp.memoryMib + pluggedMib);
  };

  const reconcileImps = async () => {
    const hostTaps: { imp: HeldRecord; handle: VmHandle }[] = [];
    const flag = context.kernelOops.readFlag();

    if (flag === 'set') {
      getImpdLogger('imps').info(
        'the kernel oopsed since the host booted (taint flag D); the host needs a reboot',
      );
    }

    if (flag === 'unknown') {
      getImpdLogger('imps').warning(
        'cannot read the kernel taint flag; imps a kernel oops held stay held',
      );
    }

    // with namespaces on, impd resumed the leases before any operation
    if (context.config.guestNetns === null) {
      await resumeSlotLeases(context);
    }

    const imps = await listImps(context.db);

    const parked = new Set(context.listParked().flatMap((entry) => entry.impIds));

    // A cut swap may have marked the old memory used before its transaction could remove the tag.
    const open = await readOpenOperations(context.db);

    const restores = open.filter((work) => work.kind === RESTORE_KIND);
    const restarts = open.filter((work) => work.kind === RESTART_KIND);

    const occupied = new Set(open.map((work) => work.targetId));

    const removing = new Set(
      open.filter((work) => work.kind === REMOVE_KIND).map((work) => work.targetId),
    );

    const restarting = new Set(restarts.map((work) => work.targetId));

    const swapping = new Set(
      restores
        .filter((work) => work.currentStep === 'swap' && work.ending === null)
        .map((work) => work.targetId),
    );

    const available = imps.filter(
      (imp) =>
        !removing.has(imp.id) &&
        !restarting.has(imp.id) &&
        !parked.has(imp.id) &&
        !(imp.state === 'sleeping' && swapping.has(imp.id)),
    );

    const bootId = context.kernelOops.readCurrentBootId();

    await removeStaleOopsHolds(
      context,
      available.filter(
        (imp) =>
          flag === 'clear' ||
          (bootId !== null && imp.oopsBootId !== null && imp.oopsBootId !== bootId),
      ),
    );

    const impIds = new Set(imps.map((imp) => imp.id));

    // recovery has run every open operation as far as it goes, so these VMs belong to operations
    // that an undo has not finished
    const heldByOperations = await readHeldVmIds(context.db);
    const bootedByOperations = await readBootedVmIds(context.db);
    const openWakes = await readOpenWakes(context.db);

    const wakesByOperations = new Set(openWakes.map((wake) => wake.vmId));

    const openSleeps = await readOpenSleeps(context.db);

    const sleepsByOperations = new Set(openSleeps.map((sleep) => sleep.vmId));

    // a fork's imp is a `creating` row that its operation still owns
    const openForks = await readOpenForks(context.db);

    const forksByOperations = new Set(openForks.map((fork) => fork.forkId));
    const forkSourceVms = new Set(openForks.map((fork) => fork.vmId));

    for (const fork of openForks) {
      occupied.add(fork.impId);
    }

    const measure = async (imp: HeldRecord) => {
      if (!occupied.has(imp.id) && imp.moveState === null && imp.state !== 'creating') {
        await measureImpDisk(context, imp, ops);
      }
    };

    // a create that a restart cut goes on once impd can boot an imp
    const createsByOperations = await readOpenCreateImps(context.db);
    const pendingForkIds = await readMemoryForkPendingIds(context.db);

    // The jail sweep kills every process of the uid, so the cgroups are empty
    // for their rmdir.
    const adopted = await context.vms.adoptVms();

    for (const vm of adopted) {
      context.adoptedHandles.set(vm.impId, { ...vm.handle, hasLiveStrays: vm.hasLiveStrays });

      const owner = imps.find((row) => row.id === vm.impId);

      if (
        owner !== undefined &&
        (removing.has(vm.impId) ||
          restarting.has(vm.impId) ||
          (owner.vmId !== vm.handle.vmId &&
            heldByOperations.has(vm.handle.vmId) &&
            restores.some((work) => work.targetId === vm.impId)))
      ) {
        vm.adoptCgroup(owner);

        if (restarting.has(vm.impId) && owner.vmId === vm.handle.vmId) {
          ops.holdSurvivor({ ...owner, vmId: vm.handle.vmId });
        }
      }
    }

    for (const impId of context.cgroups.removeOrphans(impIds)) {
      getImpdLogger('cgroup').info('removed the cgroup of imp {impId}: no imp has that id', {
        impId,
      });
    }

    if (flag === 'set') {
      for (const imp of available) {
        if (imp.state === 'running' || imp.state === 'sleeping' || imp.vmId !== null) {
          context.faults.rememberStartup(imp);
        }
      }
    }

    try {
      await Promise.all(
        available.map((listed) =>
          turns.withImpId(
            listed.id,
            async (found) => {
              if (found === undefined) {
                return;
              }

              const adoptedVm = adopted.find((vm) => vm.impId === found.id);

              const imp = await reconciler.reconcileImp(found, adoptedVm, {
                held: heldByOperations,
                booted: bootedByOperations,
                wakes: wakesByOperations,
                sleeps: sleepsByOperations,
                forks: forkSourceVms,
              });

              const handle = findImpHandle(imp);

              // A loaded guest may answer late, and killing it would lose its memory.
              if (imp.state === 'running') {
                const waiting = reconciler.isWaitingForRam(imp.id);

                const ready =
                  waiting || handle === null ? false : await context.vms.probeAgent(handle);

                const reason = waiting
                  ? 'paused until RAM is available'
                  : 'the agent does not answer yet';

                const note = ready ? '' : ` (${reason})`;

                const jailed =
                  imp.vmId !== null && imp.jailUid !== null && context.config.jailerBin !== null
                    ? 'jailed '
                    : '';

                getImpdLogger('imps')
                  .with({ imp: imp.name })
                  .info('re-adopted {jailed}firecracker VM {vmId}{note}', {
                    jailed,
                    vmId: imp.vmId ?? 'unknown',
                    note,
                  });

                if (handle !== null) {
                  const limited = await toSettledResult(setAdoptedMemoryLimit(imp, handle));

                  if (limited.status === 'rejected') {
                    getImpdLogger('cgroup').warning(
                      'could not restore memory limit for {impId}: {error}',
                      { impId: imp.id, error: getErrorMessage(limited.reason) },
                    );
                  }

                  if (adoptedVm?.handle.vmId === handle.vmId) {
                    adoptedVm.adoptCgroup(imp);
                  }

                  if (context.config.guestNetns === null) {
                    hostTaps.push({ imp, handle });
                  } else {
                    await startCounting(context, imp, handle);
                  }

                  await checkAdoptedMergeFlag(context, imp, handle);
                }

                if (ready) {
                  await writeAdoptedBoot(context, imp);
                }

                if (waiting && found.vmId !== null) {
                  await measure(imp);

                  return;
                }

                const stored = found.vmId === null && found.state === 'running' ? found : imp;

                const running = await ops.updateState(stored, {
                  kind: 'adopted',
                  vmID: imp.vmId,
                });

                await measure(running);

                return;
              }

              await measure(imp);

              if (
                imp.state !== 'creating' ||
                forksByOperations.has(imp.id) ||
                createsByOperations.has(imp.id)
              ) {
                return;
              }

              // a fork that ended, or died before its operation queued, with no memory for its imp
              // leaves nothing of it
              if (pendingForkIds.has(imp.id)) {
                try {
                  await parts.removeFailedFork(imp);
                } catch (error) {
                  if (!isImpdError(error, 'PARKED')) {
                    throw error;
                  }
                }

                return;
              }

              const error = 'impd stopped while the imp was being created';

              try {
                const isAlive = handle === null ? false : await context.vms.probeVm(handle);

                if (handle !== null && isAlive) {
                  await context.vms.stopVm(handle, { isGraceful: false });
                }
              } catch (stopError) {
                getImpdLogger('imps')
                  .with({ imp: imp.name })
                  .warning('could not stop: {error}', { error: getErrorMessage(stopError) });

                await ops.updateState(imp, { kind: 'failed', error });

                return;
              }

              await ops.updateState(imp, {
                kind: 'failed',
                survivor: null,
                error,
              });
            },
            { isMove: true },
          ),
        ),
      );
    } finally {
      context.faults.finishStartup();
    }

    // The rows hold the VM IDs that the pass above wrote, and the open operations hold the VMs they
    // launched, undo included. No template build, template restore or adopted wake is live yet.
    const rows = await listImps(context.db);

    const held = new Set([
      ...rows.flatMap((row) => (row.vmId === null ? [] : [row.vmId])),
      ...heldByOperations,
      ...adopted
        .filter((vm) => parked.has(vm.impId) || removing.has(vm.impId))
        .map((vm) => vm.handle.vmId),
    ]);

    await reconciler.killUnknownVms(held, adopted);

    // every row an older impd wrote now holds a VM ID or no VM, so a later start needs no pid
    await removeLegacyVmPids(context.db);

    // a container restart took the taps of the imps that run; a namespace's devices came back
    // before the operations resumed
    if (context.config.guestNetns === null) {
      await context.guestNetwork.ensureSlots();
      await Promise.all(hostTaps.map((tap) => startCounting(context, tap.imp, tap.handle)));
    }
  };

  return {
    reconcileImps,
    retryPausedVms: reconciler.retryPausedVms,
    isWaitingForRam: reconciler.isWaitingForRam,
  };
}

async function removeStaleOopsHolds(context: ImpHost, imps: readonly ImpRecord[]): Promise<void> {
  for (const imp of imps.filter((listed) => listed.hasOopsHold)) {
    const cleared = await commitImpFact(context.db, imp, {
      kind: 'rebooted',
      bootID: imp.oopsBootId,
    });

    if (!cleared) {
      continue;
    }

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('the host rebooted since a kernel oops held its disk');
  }
}

async function writeAdoptedBoot(
  context: ImpHost & Pick<ImpClock, 'now'> & ImpVms,
  imp: ImpRecord,
): Promise<void> {
  try {
    const ping = await sendPing(dialImpAgent(context.vms, imp));

    if (ping.bootId !== undefined) {
      await writeUnknownBoot(context.db, imp.id, ping.bootId, new Date(context.now()));
    }
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('could not read its boot id: {error}', { error: getErrorMessage(error) });
  }
}
