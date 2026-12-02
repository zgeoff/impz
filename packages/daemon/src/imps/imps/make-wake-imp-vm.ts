import type { ColdBootCause } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { removeTrustPending, updateImpActivity } from '../../platform/db/list-imps';
import type { ImpStateChange } from '../../platform/db/update-imp-state';
import { buildStoppingError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildUffdDeviceError } from '../../vm/imps-contract/build-uffd-device-error';
import { isOrdinaryBudgetError } from '../../vm/imps-contract/ram-budget-error';
import type { UnusableMemory } from '../../vm/imps-contract/types';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { createFirecrackerBackend, formatUnusableMemory } from '../../vm/runtime';
import type { HugePages } from '../../vm/runtime';
import { NoJailCgroupError } from '../../vm/runtime/no-jail-cgroup-error';
import type { RunningVm } from '../../vm/runtime/vm-runtime';
import type { WakeOutcome } from '../../vm/runtime/wake-outcome';
import {
  readSnapshotMeta,
  removeSnapshot,
  removeSnapshotMeta,
  resetSnapshotLoading,
  setSnapshotLoading,
} from '../../vm/sleep/snapshot-meta';
import { toMemoryIdentity } from '../../vm/sleep/to-memory-identity';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { VmIdentity } from '../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { buildPlacement } from './build-placement';
import { checkMergeFlag } from './check-merge-flag';
import { dialImpAgent } from './dial-imp-agent';
import { formatPageHandler } from './format-page-handler';
import { formatTimings } from './format-timings';
import type { ImpContext } from './imp-context';
import { toLockedImp } from './imp-lock';
import type { LockedImp } from './imp-lock';
import { pickHugePages } from './pick-huge-pages';
import { pickWakeHugePages } from './pick-wake-huge-pages';
import { startCounting } from './read-running-imp-usage';
import { requireImpImageArch } from './require-imp-image-arch';
import { requireNoOopsHold } from './require-no-oops-hold';
import { OOM_KILL_TRIGGER, startOomWatch } from './start-oom-watch';

interface WakeDeps {
  readonly context: ImpContext;

  readonly isStopping: () => boolean;
  readonly updateState: (imp: LockedImp, change: Readonly<ImpStateChange>) => Promise<LockedImp>;
  readonly writeIdentity: (imp: LockedImp, paths: ImpPaths, identity: VmIdentity) => void;
  readonly startColdImpVm: (
    imp: LockedImp,
    cause: Extract<ColdBootCause, 'wake_fallback'>,
    reason: string | null,
    options: Readonly<{ unusable: UnusableMemory }>,
  ) => Promise<LockedImp>;
  readonly growGuestDisk: (imp: LockedImp) => Promise<LockedImp>;
}

type LoadResult =
  | Extract<WakeOutcome, { kind: 'restored' }>
  | { readonly kind: 'failed'; readonly failure: Error; readonly isOomKill: boolean };

export function makeWakeImpVm(deps: WakeDeps): (imp: LockedImp) => Promise<LockedImp> {
  const context = deps.context;
  const backend = createFirecrackerBackend(context.identity);
  const updateState = deps.updateState;
  const startColdImpVm = deps.startColdImpVm;
  const growGuestDisk = deps.growGuestDisk;

  const wakeImpVm = async (imp: LockedImp): Promise<LockedImp> => {
    if (deps.isStopping()) {
      throw buildStoppingError();
    }

    requireNoOopsHold(context, imp);

    await requireImpImageArch(context, imp);

    await context.memoryWarm?.stop(imp.id, 'woke');

    const paths = context.findPaths(imp.id);
    const meta = readSnapshotMeta(paths);

    const unusable: UnusableMemory | null =
      meta === null
        ? { code: 'none' }
        : backend.findIncompatibility(toMemoryIdentity(meta), backend.readHostIdentity());

    if (meta === null || unusable !== null) {
      const mismatch = formatUnusableMemory(unusable ?? { code: 'none' });

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('cold boot instead of a wake: {mismatch}', { mismatch });

      return startColdImpVm(imp, 'wake_fallback', mismatch, {
        unusable: unusable ?? { code: 'none' },
      });
    }

    invariant(meta.systemDrivePath !== undefined, 'an incompatible memory names no drive');

    const hugePages = pickWakeHugePages(meta.hugePages, context.config.hugePages !== null);

    if (hugePages === '2M' && !context.probeUffdDevice()) {
      throw buildUffdDeviceError();
    }

    // a wake that cannot have its cgroup is refused before admission can sleep other imps for it
    context.vms.setupCgroup(buildPlacement(imp));

    try {
      await context.admission.admit({
        id: imp.id,
        name: imp.name,
        reserveMib: Math.max(meta.ramMib, context.config.wakeReserveMib),
        memoryMib: imp.maxMemoryMib,
        hugePagesMib: hugePages === '2M' ? imp.memoryMib : 0,
      });
    } catch (error) {
      if (!isOrdinaryBudgetError(error) || !canBootOnPool(imp)) {
        throw error;
      }

      const reason = `${getErrorMessage(error)}, so it boots on the huge page pool`;

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('cold boot instead of a wake: {reason}', { reason });

      return startColdImpVm(imp, 'wake_fallback', reason, {
        unusable: { code: 'no-room', detail: getErrorMessage(error) },
      });
    }

    // The load restores what the guest held plugged, so the host limit allows it first.
    context.host.memoryLimit?.setGuestMib(imp.id, imp.memoryMib + (meta.pluggedMib ?? 0));

    if (meta.pluggedMib !== undefined) {
      context.pluggedSizes.write(imp.id, meta.pluggedMib);
    }

    const started = performance.now();

    setSnapshotLoading(paths);

    const loaded = await loadSnapshot(imp, {
      systemDrivePath: meta.systemDrivePath,
      hugePages,
    }).catch(async (error: unknown) => {
      context.admission.release(imp.id);

      // a VM that will not die may hold the disk, so the imp goes to error with its snapshot, and
      // its row names the survivor
      if (error instanceof VmSurvivedError) {
        await updateState(imp, {
          reason: 'failed',
          state: 'error',
          vmId: error.vmId,
          error: `could not stop: ${error.message.split('\n')[0] ?? ''}`,
        });

        throw error;
      }

      // a wake that cannot start stays asleep with its snapshot
      resetSnapshotLoading(paths);
      throw error;
    });

    if (loaded.kind === 'failed') {
      return startAfterFailedWake(imp, paths, loaded.failure, {
        code: 'load-failed',
        detail: loaded.failure.message.split('\n')[0] ?? '',
        isOomKill: loaded.isOomKill,
      });
    }

    const woken = loaded.vm;

    // The snapshot reopens the drive the VM booted from, so its agent answers
    // with the version it had then, and any other version is another VM.
    if (meta.agentVersion !== undefined && woken.agentVersion !== meta.agentVersion) {
      await stopWrongVm(imp, woken);

      const wrong = new Error(
        `the agent answered as ${woken.agentVersion}, not ${meta.agentVersion}`,
      );

      return startAfterFailedWake(imp, paths, wrong, {
        code: 'wrong-guest',
        detail: wrong.message,
      });
    }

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

    await startCounting(context, imp, woken.handle);
    await checkMergeFlag(context, imp, woken.handle);
    await updateImpActivity(context.db, imp.id, new Date());

    if (woken.bootId !== undefined) {
      await writeUnknownBoot(context.db, imp.id, woken.bootId, new Date());
    }

    const running = await updateState(imp, {
      reason: 'woke',
      detail: { durationMs: wakeMs, steps: woken.timings },
      state: 'running',
      vmId: woken.handle.vmId,
      error: null,
      sleptAt: null,
      firecrackerVersion: woken.firecrackerVersion,
    });

    removeSnapshotMeta(paths);

    const trusted = running.isTrustPending ? await applyPendingTrust(running) : running;

    if (!trusted.isDiskGrowPending) {
      return trusted;
    }

    return growGuestDisk(trusted).catch(() => trusted);
  };

  const applyPendingTrust = async (imp: LockedImp): Promise<LockedImp> => {
    try {
      const env = await context.readExecEnv(imp, dialImpAgent(context.vms, imp));

      if (env.kind === 'untrusted') {
        logTrustFailure(imp, env.detail);

        return imp;
      }

      const trusted = await removeTrustPending(context.db, imp.id);

      return toLockedImp(imp, trusted);
    } catch (error) {
      logTrustFailure(imp, getErrorMessage(error));

      return imp;
    }
  };

  const canBootOnPool = (imp: LockedImp): boolean =>
    pickHugePages({ isOn: context.config.hugePages !== null, isElasticTransparent: false }, imp) ===
    '2M';

  // the guest left its 2 MiB pages behind, and holds no pool pages from here on
  const writeHostPagesIdentity = (imp: LockedImp, paths: ImpPaths): void => {
    const booted = readVmIdentity(paths);

    if (booted !== null) {
      const { hugePages: _, ...onHostPages } = booted;

      deps.writeIdentity(imp, paths, onHostPages);
    }
  };

  const loadSnapshot = async (
    imp: LockedImp,
    snapshot: Readonly<{ systemDrivePath: string; hugePages: HugePages | null }>,
  ): Promise<LoadResult> => {
    const hasOomKill = startOomWatch(context.host.cgroups, imp.id);

    try {
      // A container restart takes the taps with it.
      await context.egress.requireImp(imp.id);
      await context.taps.setupTap(context.findAddress(imp.slot), context.findJailUser(imp));

      const vm = await context.vms.wakeVm({
        ...buildPlacement(imp),
        readOnlyFiles: [snapshot.systemDrivePath],
        ...(snapshot.hugePages !== null && { hugePages: snapshot.hugePages }),
      });

      return { kind: 'restored', vm };
    } catch (error) {
      if (error instanceof NoJailCgroupError || error instanceof VmSurvivedError) {
        throw error;
      }

      const failure = error instanceof Error ? error : new Error(getErrorMessage(error));
      const isOomKill = hasOomKill();

      return {
        kind: 'failed',
        isOomKill,
        failure: isOomKill
          ? new Error(`wake failed: ${OOM_KILL_TRIGGER}\n${failure.message}`, { cause: failure })
          : failure,
      };
    }
  };

  // A VM that will not stop still has the disk open, and a cold boot now would
  // put two VMs on one disk.
  const stopWrongVm = async (imp: LockedImp, vm: RunningVm): Promise<void> => {
    try {
      await context.vms.stopVm(vm.handle, { isGraceful: false });
    } catch (error) {
      const message = getErrorMessage(error);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('could not stop the woken VM: {message}', { message });

      context.admission.release(imp.id);

      // the snapshot stays: the guest ran, and the stop that clears the error removes it
      await updateState(imp, {
        reason: 'failed',
        state: 'error',
        vmId: vm.handle.vmId,
        error: `could not stop: ${message}`,
      });

      throw error;
    }
  };

  const startAfterFailedWake = async (
    imp: LockedImp,
    paths: ImpPaths,
    error: Readonly<Error>,
    unusable: UnusableMemory,
  ): Promise<LockedImp> => {
    const failure = error.message.split('\n')[0] ?? '';

    getImpdLogger('imps').with({ imp: imp.name }).warning('{failure}; booting cold', { failure });

    context.admission.release(imp.id);

    // The load may have run the guest, which can write its disk, so the
    // snapshot no longer matches it even if the cold boot is turned away.
    removeSnapshot(paths);

    const stopped = await updateState(imp, {
      reason: 'stopped',
      detail: { trigger: failure },
      state: 'stopped',
      vmId: null,
    });

    return startColdImpVm(stopped, 'wake_fallback', failure, { unusable });
  };

  return wakeImpVm;
}

function logTrustFailure(imp: LockedImp, error: string): void {
  getImpdLogger('imps')
    .with({ imp: imp.name })
    .warning('broker CA after the wake: {error}', { error });
}
