import { getErrorMessage } from '@impz/shared';
import { createSemaphore } from '@impz/shared/limits/semaphore';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { RunningVm } from '../../drivers/vm/types';
import { buildVmId } from '../../drivers/vm/vm-handle';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import { buildStoppingRefusal } from '../../errors/build-stopping-refusal';
import { RefusalError } from '../../errors/refusal-error';
import { buildUffdDeviceRefusal } from '../../host-memory/build-uffd-device-refusal';
import { findRefusedBudget } from '../../host-memory/find-refused-budget';
import { readImpById, updateImpActivity } from '../../rows/list-imps';
import { OOM_KILL_TRIGGER } from '../../state/constants';
import { hasKernelFault } from '../../state/decide-imp-change';
import { writeUnknownBoot } from '../../state/list-cold-boots';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import { writeIdentity } from '../boot/write-boot-identity';
import { formatUnusableMemory } from '../load/format-unusable-memory';
import type { Fallback, WakeAdmission, WakeRequest } from '../load/types';
import { readBootIdentitySync } from '../saved-memory/read-boot-identity-sync';
import { toMemoryIdentity } from '../saved-memory/to-memory-identity';
import { buildPlacement } from '../start/build-placement';
import { formatTimings } from '../start/format-timings';
import { findElasticPoolMib, getPoolChargeMib } from '../start/get-pool-charge-mib';
import { pickHugePages } from '../start/pick-huge-pages';
import { requireImpImageArch } from '../start/require-imp-image-arch';
import { requireNoOopsHold } from '../start/require-no-oops-hold';
import { formatPageHandler } from './format-page-handler';
import { pickWakeHugePages } from './pick-wake-huge-pages';
import { setUpWakeLease } from './set-up-wake-lease';
import type { WakesDependencies } from './types';

// A wake reads its memory file in; past a few at once they slow each other more than they gain. A
// wake that falls back to a template boot holds its slot while it waits for a template slot, so the
// two pools stay apart.
const WAKE_CONCURRENCY = 4;

interface Wakes {
  // Resumes the guest of a sleeping imp from its memory. An imp whose memory can't load boots fresh,
  // and one whose wake is refused stays asleep with its memory.
  readonly wakeImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

export function createWakes(deps: Readonly<WakesDependencies>): Wakes {
  const slots = createSemaphore(WAKE_CONCURRENCY);

  // Answers with the rest of the wake, to run once the slot is free: the hooks after a start wait for
  // the guest, and one that stalls would hold up the wake of another imp.
  const wakeInSlot = async (imp: HeldRecord): Promise<() => Promise<HeldRecord>> => {
    if (deps.isStopping()) {
      throw new RefusalError(buildStoppingRefusal());
    }

    await requireNoOopsHold(deps, imp);
    await requireImpImageArch(deps, imp);

    await deps.memoryWarm?.stop(imp.id, 'woke');

    const paths = deps.findPaths(imp.id);

    const memory = await deps.sleepMemory.read(imp.id);

    const meta = memory?.meta ?? null;

    // A fork's first wake restores memory that holds the source's identity, so it needs a claim, and
    // a guest in a jail and a namespace to keep the source's path to its drive and socket. Without
    // either, the memory is given up and the guest boots fresh.
    const forkMeta = meta?.fork;

    const canRestoreFork =
      forkMeta === undefined || (deps.config.guestNetns !== null && deps.config.jailerBin !== null);

    const claim =
      forkMeta === undefined
        ? null
        : {
            kind: 'reidentify' as const,
            claimId: memory?.artifact.id ?? '',
            hostname: imp.name,
            machineId: forkMeta.machineId,
            isHostKeyReset: true,
          };

    const leaseState = claim === null ? 'open' : 'claiming';
    const hugePages = pickWakeHugePages(meta?.hugePages, deps.config.hugePages !== null);

    // the imp as its last state change left it, for the boot that follows a fallback
    let current = imp;
    let isBooting = false;
    const started = performance.now();

    const bootFresh = async (fallback: Fallback, vmID?: string): Promise<RunningVm> => {
      const reason = formatFallbackReason(fallback);

      const isLoadFailure =
        fallback.reason.code === 'load-failed' || fallback.reason.code === 'wrong-guest';

      if (isLoadFailure) {
        getImpdLogger('imps').with({ imp: imp.name }).warning('{reason}; booting cold', { reason });
      } else {
        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('cold boot instead of a wake: {reason}', { reason });
      }

      if (!deps.admission.endStart(vmId)) {
        throw new VmSurvivedError(0, 'Cannot confirm exit after waking the VM', vmId);
      }

      // A load that reached resume ran the guest, whose VM is gone, so the imp is stopped. A load
      // that never reached it leaves the imp asleep with its memory, for a boot that admission
      // refuses.
      const observed = deps.faults.findEnd(imp.id);
      const end = observed?.vmID === vmID ? observed : undefined;

      if (end?.committed !== undefined) {
        deps.faults.forgetEnd(imp.id);

        current = toHeldRecord(imp, end.committed);

        await requireNoOopsHold(deps, current);
      }

      let fault = end?.fault ?? null;

      if (end === undefined && vmID !== undefined) {
        deps.faults.sampleKernelFault(imp, vmID);

        fault = deps.faults.readVMFault(imp, vmID);
      }

      const unexpected = end?.unexpected ?? false;
      const held = hasKernelFault(fault, vmID ?? null, unexpected);
      const ended = { trigger: reason, vmID: vmID ?? null, fault, unexpected };

      if (isLoadFailure && !fallback.isMemoryKept) {
        const writeDrop = await deps.prepareMemoryDrop(imp.id);

        current = await deps.updateState(
          imp,
          { kind: 'stopped', how: 'memory-gone', ...ended },
          writeDrop,
        );
      } else if (isLoadFailure && held) {
        current = await deps.updateState(imp, { kind: 'sleeping', how: 'memory-kept', ...ended });
      }

      isBooting = true;

      return deps.startFallback(current);
    };

    // The wake keeps the memory's files for its guest, which builds its next diff on them. A wake
    // that ends with no guest from this memory lets the hold go again.
    if (memory !== null) {
      await deps.sleepMemory.hold(imp.id, memory);
    }

    const vmId = buildVmId();

    const request: WakeRequest = {
      vmId,
      ...buildPlacement(imp),
      setUpLease: () => setUpWakeLease(deps, imp, leaseState),
      readOnlyFiles: meta?.systemDrivePath === undefined ? [] : [meta.systemDrivePath],
      ...(hugePages !== null && { hugePages }),
      memory: meta === null || !canRestoreFork ? undefined : toMemoryIdentity(meta),
      fork: forkMeta === undefined ? null : { sourceDiskPath: forkMeta.sourceDiskPath },
      memoryFiles:
        memory === null
          ? undefined
          : { artifactId: memory.artifact.id, vmstate: memory.vmstate, memFile: memory.memFile },
      onUnusableMemory: 'boot',
      bootFresh,
      expectedAgentVersion: meta?.agentVersion,
      claim,
    };

    const ask = async (): Promise<WakeAdmission> => {
      invariant(meta !== null, 'a wake with no memory admits nothing');

      if (hugePages === '2M' && !deps.probeUffdDevice()) {
        throw new RefusalError(buildUffdDeviceRefusal());
      }

      // a wake that cannot have its cgroup is refused before admission can sleep other imps for it
      deps.vms.setupCgroup(buildPlacement(imp));

      const elasticPoolMib = findElasticPoolMib(imp, hugePages, meta.pluggedMib);

      try {
        await deps.admission.admit({
          vmId,
          id: imp.id,
          name: imp.name,
          reserveMib: Math.max(meta.ramMib, deps.config.wakeReserveMib),
          memoryMib: imp.maxMemoryMib,
          hugePagesMib: getPoolChargeMib(imp, hugePages),
          ...(elasticPoolMib !== undefined && { elasticPoolMib }),
        });
      } catch (error) {
        if (findRefusedBudget(error) !== 'ordinary' || !canBootOnPool(imp)) {
          throw error;
        }

        return { kind: 'no-room', detail: getErrorMessage(error) };
      }

      return { kind: 'admitted' };
    };

    const wake = async () => {
      if (deps.loads.readRefusal(request) !== null) {
        return deps.loads.wakeVM(request);
      }

      const admission = await ask();

      if (admission.kind === 'no-room') {
        return deps.loads.wakeVM({ ...request, admission });
      }

      // a lease that can't be set up is a failed load, which boots fresh
      const setUp = request.setUpLease();

      const lease = await toSettledResult(setUp);

      if (lease.status === 'fulfilled') {
        await deps.startHooks.requireStart(imp);
      }

      return deps.loads.wakeVM({
        ...request,
        admission,
        setUpLease: () => setUp,
      });
    };

    const outcome = await wake().catch(async (error: unknown) => {
      // the boot reports its own failures
      if (isBooting) {
        throw error;
      }

      let failure = error;

      if (!(error instanceof VmSurvivedError) && !deps.admission.endStart(vmId)) {
        failure = new VmSurvivedError(0, `Cannot confirm exit after waking VM ${vmId}`, vmId);
      }

      if (failure instanceof VmSurvivedError && failure.vmId !== null) {
        deps.holdSurvivor(imp, failure.vmId, undefined);
      }

      await deps.sleepMemory.release(imp.id);

      // a VM that will not die may hold the disk, so the imp goes to error with its snapshot, and
      // its row names the survivor
      if (failure instanceof VmSurvivedError) {
        const message = failure.message.split('\n')[0] ?? '';

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .warning('could not stop the woken VM: {message}', { message });

        await deps.updateState(imp, {
          kind: 'failed',
          survivor: failure.vmId,
          error: `could not stop: ${message}`,
        });

        throw failure;
      }

      // a wake that cannot start stays asleep with its snapshot
      throw error;
    });

    if (outcome.kind === 'booted') {
      return () =>
        deps.writeFallback(current, outcome.vm, {
          reason: formatFallbackReason(outcome.fallback),
          fallback: outcome.fallback,
        });
    }

    const woken = outcome.vm;
    const wakeMs = Math.round(performance.now() - started);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('woke VM {vmId} in {wakeMs}ms {timings}{pageHandler}', {
        vmId: woken.handle.vmId,
        wakeMs: String(wakeMs),
        timings: formatTimings(woken.timings),
        pageHandler: formatPageHandler(woken.pageHandler),
      });

    if (hugePages === 'None') {
      writeHostPagesIdentity(imp, paths);
    }

    await deps.observeGuest(imp, woken.handle);

    await updateImpActivity(deps.db, imp.id, new Date(deps.now()));

    if (woken.bootId !== undefined) {
      await writeUnknownBoot(deps.db, imp.id, woken.bootId, new Date(deps.now()));
    }

    return async () => {
      // the wake committed the row as running, in the step that saw the guest answer
      await deps.startHooks.runAfterStart({
        id: imp.id,
        name: imp.name,
        vmId: woken.handle.vmId,
      });

      const record = await readImpById(deps.db, imp.id);

      invariant(record !== undefined, `imp ${imp.id} vanished while its wake ran`);

      const running = toHeldRecord(imp, record);

      if (!running.isDiskGrowPending) {
        return running;
      }

      return deps.growGuestDisk(running).catch(() => running);
    };
  };

  // Never an elastic imp: a wake that admission refuses keeps its processes asleep.
  const canBootOnPool = (imp: HeldRecord): boolean =>
    pickHugePages(
      {
        isOn: deps.config.hugePages !== null,
        isElasticTransparent: false,
        isElasticPool: false,
      },
      imp,
    ) === '2M';

  return {
    // The stop is checked in the slot, so a wake that still waits for one when impd stops leaves its
    // memory untouched.
    wakeImp: async (imp) => {
      const finish = await slots.run(() => wakeInSlot(imp));

      return finish();
    },
  };
}

// the sentence that the event and the imp's status give for a wake that booted fresh
function formatFallbackReason(fallback: Readonly<Fallback>): string {
  const reason = fallback.reason;

  if (reason.code === 'no-room') {
    return `${reason.detail}, so it boots on the huge page pool`;
  }

  if (reason.code === 'load-failed' && reason.isOomKill) {
    return `wake failed: ${OOM_KILL_TRIGGER}`;
  }

  return formatUnusableMemory(reason);
}

// the guest left its 2 MiB pages behind, and holds no pool pages from here on
function writeHostPagesIdentity(imp: HeldRecord, paths: ImpPaths): void {
  const booted = readBootIdentitySync(paths);

  if (booted !== null) {
    const { hugePages: _, ...onHostPages } = booted;

    writeIdentity(imp, paths, onHostPages);
  }
}
