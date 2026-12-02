import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { removeTrustPending, updateImpActivity } from '../../platform/db/list-imps';
import type { ImpStateChange } from '../../platform/db/update-imp-state';
import { buildStoppingError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildUffdDeviceError } from '../../vm/imps-contract/build-uffd-device-error';
import { isOrdinaryBudgetError } from '../../vm/imps-contract/ram-budget-error';
import type { Fallback } from '../../vm/imps-contract/types';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { formatUnusableMemory } from '../../vm/runtime';
import type { RunningVm } from '../../vm/runtime/vm-runtime';
import {
  readSnapshotMeta,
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
  readonly bootFallbackVm: (imp: LockedImp) => Promise<RunningVm>;
  readonly recordFallbackBoot: (
    imp: LockedImp,
    vm: RunningVm,
    boot: Readonly<{ reason: string; fallback: Fallback }>,
  ) => Promise<LockedImp>;
  readonly growGuestDisk: (imp: LockedImp) => Promise<LockedImp>;
}

export function makeWakeImpVm(deps: WakeDeps): (imp: LockedImp) => Promise<LockedImp> {
  const context = deps.context;
  const updateState = deps.updateState;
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
    const hugePages = pickWakeHugePages(meta?.hugePages, context.config.hugePages !== null);
    let oomWatch: (() => boolean) | null = null;
    let isLoadingSet = false;

    // the imp as its last state change left it, for the boot that follows a fallback
    let current = imp;
    let isBooting = false;
    const started = performance.now();

    const outcome = await context.vms
      .wakeVm({
        ...buildPlacement(imp),
        readOnlyFiles: meta?.systemDrivePath === undefined ? [] : [meta.systemDrivePath],
        ...(hugePages !== null && { hugePages }),
        memory: meta === null ? undefined : toMemoryIdentity(meta),
        onUnusableMemory: 'boot',
        expectedAgentVersion: meta?.agentVersion,
        admit: async () => {
          invariant(meta !== null, 'a wake with no memory admits nothing');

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

            return { kind: 'no-room', detail: getErrorMessage(error) };
          }

          // The load restores what the guest held plugged, so the host limit allows it first.
          context.host.memoryLimit?.setGuestMib(imp.id, imp.memoryMib + (meta.pluggedMib ?? 0));

          if (meta.pluggedMib !== undefined) {
            context.pluggedSizes.write(imp.id, meta.pluggedMib);
          }

          setSnapshotLoading(paths);

          isLoadingSet = true;

          return { kind: 'admitted' };
        },
        connect: async () => {
          oomWatch = startOomWatch(context.host.cgroups, imp.id);

          // A container restart takes the taps with it.
          await context.egress.requireImp(imp.id);
          await context.taps.setupTap(context.findAddress(imp.slot), context.findJailUser(imp));
        },
        isOomKill: () => oomWatch?.() ?? false,
        boot: async (fallback) => {
          const reason = formatFallbackReason(fallback);

          // the load may have run the guest, whose VM is gone and whose RAM is free
          if (fallback.reason.code === 'load-failed' || fallback.reason.code === 'wrong-guest') {
            getImpdLogger('imps')
              .with({ imp: imp.name })
              .warning('{reason}; booting cold', { reason });

            context.admission.release(imp.id);

            current = await updateState(imp, {
              reason: 'stopped',
              detail: { trigger: reason },
              state: 'stopped',
              vmId: null,
            });
          }

          if (fallback.reason.code !== 'load-failed' && fallback.reason.code !== 'wrong-guest') {
            getImpdLogger('imps')
              .with({ imp: imp.name })
              .info('cold boot instead of a wake: {reason}', { reason });
          }

          // memory that no guest resumed from is the imp's again if the boot is refused
          if (fallback.isMemoryKept && isLoadingSet) {
            resetSnapshotLoading(paths);

            isLoadingSet = false;
          }

          isBooting = true;

          return deps.bootFallbackVm(current);
        },
      })
      .catch(async (error: unknown) => {
        // the boot reports its own failures
        if (isBooting) {
          throw error;
        }

        context.admission.release(imp.id);

        // a VM that will not die may hold the disk, so the imp goes to error with its snapshot, and
        // its row names the survivor
        if (error instanceof VmSurvivedError) {
          const message = error.message.split('\n')[0] ?? '';

          getImpdLogger('imps')
            .with({ imp: imp.name })
            .warning('could not stop the woken VM: {message}', { message });

          await updateState(imp, {
            reason: 'failed',
            state: 'error',
            vmId: error.vmId,
            error: `could not stop: ${error.message.split('\n')[0] ?? ''}`,
          });

          throw error;
        }

        // a wake that cannot start stays asleep with its snapshot
        if (isLoadingSet) {
          resetSnapshotLoading(paths);
        }

        throw error;
      });

    if (outcome.kind === 'booted') {
      // the boot wrote the disk, so no later wake loads the kept memory
      if (outcome.fallback.isMemoryKept) {
        removeSnapshotMeta(paths);
      }

      return deps.recordFallbackBoot(current, outcome.vm, {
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

  return wakeImpVm;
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

function logTrustFailure(imp: LockedImp, error: string): void {
  getImpdLogger('imps')
    .with({ imp: imp.name })
    .warning('broker CA after the wake: {error}', { error });
}
