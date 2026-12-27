import { formatImpRef } from '@impz/api';
import type { ColdBootCause } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { buildStopOperations } from '../../core/life/stop/build-stop-operations';
import type { StopOperations } from '../../core/life/stop/build-stop-operations';
import type { StopPart } from '../../core/life/stop/types';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { pickColdBootLink } from '../../host-net/leases/pick-cold-boot-link';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import { removeNextBootCause, writeColdBoot } from '../../platform/db/list-cold-boots';
import { removeIdentityReset, updateImpActivity, updateImpDisk } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { requireTransition } from '../../platform/db/require-transition';
import type { ImpStateChange } from '../../platform/db/update-imp-state';
import {
  buildAgentOutdatedApiError,
  buildStoppingError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { isAgentError } from '../../vm/agent-client/is-agent-error';
import { buildUffdDeviceError } from '../../vm/imps-contract/build-uffd-device-error';
import { isHugePoolError } from '../../vm/imps-contract/ram-budget-error';
import type { Fallback } from '../../vm/imps-contract/types';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import type { HugePages } from '../../vm/runtime';
import type { RunningVm } from '../../vm/runtime/vm-runtime';
import { writeVmIdentity } from '../../vm/sleep/vm-identity';
import type { VmIdentity } from '../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { checkMergeFlag } from './check-merge-flag';
import { dropSleepMemory } from './drop-sleep-memory';
import { findImpHandle } from './find-imp-handle';
import { findElasticPoolMib, getPoolChargeMib } from './get-pool-charge-mib';
import { holdColdTemplate } from './hold-cold-template';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpContext } from './imp-context';
import { makeSleepImpVm } from './make-sleep-imp-vm';
import type { YoungGuestWait } from './make-sleep-imp-vm';
import { makeWakeImpVm } from './make-wake-imp-vm';
import { pickHugePages, readPageSettings } from './pick-huge-pages';
import { pickTemplatesOffReason } from './pick-templates-off-reason';
import { startCounting } from './read-running-imp-usage';
import { requireImpImageArch } from './require-imp-image-arch';
import { requireNoOopsHold } from './require-no-oops-hold';
import { findSessionLogImp } from './session-logs/find-session-log-imp';
import { setUpBootLease } from './set-up-boot-lease';
import { setUpColdBootLease } from './set-up-cold-boot-lease';
import type { ColdBootLeasePurpose } from './set-up-cold-boot-lease';
import { startColdVm } from './start-cold-vm';
import { updateLockedImpState } from './update-locked-imp-state';

// Each snapshot write puts the whole memory file through the page cache, so
// only a few run at once.
const SLEEP_CONCURRENCY = 2;

// A wake and a template restore each read their memory file in; past a few at
// once they slow each other more than they gain.
const RESTORE_CONCURRENCY = 4;

interface AdmittedColdBoot {
  readonly paths: ImpPaths;
  readonly address: SlotAddress;
  readonly hugePages: HugePages;
  readonly admitStarted: number;
}

interface ColdBootRecord {
  readonly cause: Exclude<ColdBootCause, 'recovery' | 'unknown'>;
  readonly reason: string | null;
  readonly fallback: Fallback | null;
}

interface NewBootOptions {
  readonly isRefusalKept?: boolean;
}

export interface ImpVmOps extends StopOperations<YoungGuestWait> {
  readonly holdSurvivor: (source: ImpRecord) => void;
  readonly updateState: (imp: HeldRecord, change: Readonly<ImpStateChange>) => Promise<HeldRecord>;

  readonly writeFailure: (imp: HeldRecord, error: unknown) => Promise<void>;

  readonly startImpVm: (
    imp: HeldRecord,
    cause: Extract<ColdBootCause, 'start' | 'restore'>,
  ) => Promise<HeldRecord>;

  // A boot that is refused before it starts writes `error` on the new imp, unless its caller takes
  // the imp away again.
  readonly startNewImpVm: (
    imp: HeldRecord,
    diskReady: Promise<unknown>,
    options?: NewBootOptions,
  ) => Promise<HeldRecord>;

  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;

  readonly growGuestDisk: (imp: HeldRecord) => Promise<HeldRecord>;

  readonly withSleepSlot: <T>(task: () => Promise<T>) => Promise<T>;

  readonly stopVmStarts: () => void;
}

export function createImpVmOps(context: ImpContext, parts: readonly StopPart[]): ImpVmOps {
  const sleepSlots = createSemaphore(SLEEP_CONCURRENCY);

  // A wake that falls back to a template boot holds its wake slot while it
  // waits for a template slot, so the two pools stay apart.
  const wakeSlots = createSemaphore(RESTORE_CONCURRENCY);
  const templateSlots = createSemaphore(RESTORE_CONCURRENCY);
  let isStopping = false;

  const updateState = async (
    imp: HeldRecord,
    change: Readonly<ImpStateChange>,
  ): Promise<HeldRecord> => {
    const updated = await updateLockedImpState(context.db, imp, change);

    if (imp.vmId !== null && imp.vmId !== updated.vmId) {
      context.tracker.endVm(imp.id, imp.vmId);
    }

    if (change.state !== 'running') {
      context.sessions.forget(imp.id);
      context.inners.forget(imp.id);
    }

    if (change.state === 'stopped' || change.state === 'error') {
      ignoreRejection(
        context.sessionLogs.endImp(findSessionLogImp(context, updated)),
        'closeImpLogs logs each of its failures',
      );
    }

    return updated;
  };

  const writeFailure = async (
    imp: HeldRecord,
    error: unknown,
    vmId: string | null = null,
  ): Promise<void> => {
    const message = getErrorMessage(error);

    getImpdLogger('imps').with({ imp: imp.name }).info('{message}', { message });

    await updateState(imp, {
      reason: 'failed',
      state: 'error',
      vmId,
      error: message.split('\n')[0] ?? '',
    });
  };

  // gates a cold boot and asks for its RAM, and takes nothing back when it is refused
  const runColdBootAdmission = async (
    imp: HeldRecord,
    isRefusalKept = true,
  ): Promise<AdmittedColdBoot> => {
    try {
      if (isStopping) {
        throw buildStoppingError();
      }

      requireNoOopsHold(context, imp);
    } catch (error) {
      if (imp.state === 'creating' && isRefusalKept) {
        await writeFailure(imp, error);
      }

      throw error;
    }

    const paths = context.findPaths(imp.id);
    const address = context.findAddress(imp.slot);
    const admitStarted = performance.now();

    const hugePages = await runPagedAdmission(imp);

    return { paths, address, hugePages, admitStarted };
  };

  // Admits a cold boot on the pages it may have. An elastic imp that the pool has no room for
  // boots on the pages it would have with IMP_ELASTIC_POOL_PAGES off; a fixed imp is refused.
  const runPagedAdmission = async (imp: HeldRecord): Promise<HugePages> => {
    const settings = readPageSettings(context);
    const picked = pickHugePages(settings, imp);

    if (picked === '2M' && !context.probeUffdDevice()) {
      throw buildUffdDeviceError();
    }

    const admit = (hugePages: HugePages) => {
      // a fresh guest has nothing plugged
      const elasticPoolMib = findElasticPoolMib(imp, hugePages, 0);

      return context.admission.admit({
        id: imp.id,
        name: imp.name,
        reserveMib: Math.ceil((imp.memoryMib * context.config.bootReservePercent) / 100),
        memoryMib: imp.maxMemoryMib,
        hugePagesMib: getPoolChargeMib(imp, hugePages),
        ...(elasticPoolMib !== undefined && { elasticPoolMib }),
      });
    };

    try {
      await admit(picked);

      return picked;
    } catch (error) {
      if (picked !== '2M' || imp.maxMemoryMib <= imp.memoryMib || !isHugePoolError(error)) {
        throw error;
      }

      const offPool = pickHugePages({ ...settings, isElasticPool: false }, imp);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('booting off the huge page pool: {reason}', { reason: getErrorMessage(error) });

      await admit(offPool);

      return offPool;
    }
  };

  const runAdmittedBoot = async (
    imp: HeldRecord,
    admitted: Readonly<AdmittedColdBoot>,
    diskReady: Promise<unknown>,
  ): Promise<RunningVm> => {
    const setupStarted = performance.now();
    const loadBefore = context.host.hostLoad?.read() ?? null;

    await context.egress.requireImp(imp.id);

    const isNetnsOn = context.config.guestNetns !== null;
    const link = pickColdBootLink(isNetnsOn, admitted.address.guestIp6 !== null, admitted.address);

    // the template is chosen before the lease, because a restore needs a `claiming` one
    const template = await holdColdTemplate(context, imp, admitted.hugePages);

    const setUpLease = (purpose: ColdBootLeasePurpose) =>
      setUpColdBootLease(context, imp, { purpose, link, address: admitted.address });

    // the boot attaches to the lease that this setup ends with: the one it kept or the one it made
    const booting = await setUpBootLease(
      {
        releaseTemplate: async (files) => {
          await context.templates?.release(files, imp.id);
        },
      },
      imp,
      template,
      setUpLease,
    );

    const held = booting.lease;

    const hostSteps = {
      admit: Math.round(setupStarted - admitted.admitStarted),
      setup: Math.round(performance.now() - setupStarted),
    };

    // The cgroup keeps a plugged size from before a sleep, which a fresh
    // guest that holds nothing plugged must not inherit.
    context.host.memoryLimit?.setGuestMib(imp.id, imp.memoryMib);

    return startColdVm(context, {
      imp,
      paths: admitted.paths,
      lease: held,
      template: booting.template,
      setUpKernelLease: () => setUpLease('kernel'),
      runRestore: templateSlots.run,
      hugePages: admitted.hugePages,
      hostSteps,
      loadBefore,
      diskReady,
    });
  };

  const writeColdBootRecord = async (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<ColdBootRecord>,
  ): Promise<HeldRecord> => {
    const cause = boot.cause;
    const reason = boot.reason;
    const fallback = boot.fallback;
    const paths = context.findPaths(imp.id);

    await startCounting(context, imp, vm.handle);
    await checkMergeFlag(context, imp, vm.handle);

    writeIdentity(imp, paths, {
      ...context.identity,
      agentVersion: vm.agentVersion,
      bootReason: reason,
      ...(fallback !== null && { fallback }),
      ...(vm.hugePages !== 'None' && { hugePages: vm.hugePages }),
    });

    await updateImpActivity(context.db, imp.id, new Date(context.now()));

    await (vm.bootId === undefined
      ? removeNextBootCause(context.db, imp.id)
      : writeColdBoot(context.db, imp.id, {
          bootId: vm.bootId,
          cause,
          at: new Date(context.now()),
        }));

    const running = await updateState(imp, {
      reason: 'booted',
      detail: {
        durationMs: countStepsMs(vm.timings),
        steps: vm.timings,
        ...(reason !== null && { coldBootReason: reason }),
        ...(fallback !== null && { fallback }),
        ...(vm.restoredFrom !== undefined && { restoredFrom: vm.restoredFrom }),
      },
      ...(fallback !== null && { countsWake: true }),
      state: 'running',
      vmId: vm.handle.vmId,
      error: null,
      sleptAt: null,
      firecrackerVersion: vm.firecrackerVersion,
    });

    const reset =
      running.isIdentityResetPending && vm.identityReset === 'ok'
        ? await removeLockedIdentityReset(running)
        : running;

    if (reset.isIdentityResetPending) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('the identity reset did not finish ({identityReset}); the next boot tries again', {
          identityReset: vm.identityReset ?? 'no report',
        });
    }

    return reset.isDiskGrowPending ? setGrowPending(reset, false) : reset;
  };

  const writeColdBootFailure = async (imp: HeldRecord, error: unknown): Promise<void> => {
    // a survivor may still run, so it keeps its pool charge and cap until a stop ends it
    if (!(
      error instanceof VmSurvivedError && holdSurvivorPool(context, imp, findImpHandle(error))
    )) {
      context.admission.release(imp.id);
    }

    // a VM that will not die may hold the disk, so the row names the survivor for the next stop
    const survivorVmId = error instanceof VmSurvivedError ? error.vmId : null;

    await writeFailure(imp, error, survivorVmId);
  };

  const startColdImpVm = async (
    imp: HeldRecord,
    cause: Exclude<ColdBootCause, 'recovery' | 'unknown' | 'wake_fallback'>,
    reason: string | null,
    options: Readonly<{ diskReady?: Promise<unknown> } & NewBootOptions> = {},
  ): Promise<HeldRecord> => {
    const admitted = await runColdBootAdmission(imp, options.isRefusalKept);

    try {
      // A memory snapshot loads only with the disk it was taken with. It goes
      // after admission, so a sleeping imp the budget turns away keeps it.
      await dropSleepMemory(context, imp.id);

      const vm = await runAdmittedBoot(imp, admitted, options.diskReady ?? Promise.resolve());

      return await writeColdBootRecord(imp, vm, {
        cause,
        reason: reason ?? pickTemplatesOffReason(context.config),
        fallback: null,
      });
    } catch (error) {
      await writeColdBootFailure(imp, error);

      throw error;
    }
  };

  // the boot of a wake whose runtime gave up on its memory
  const runFallbackBoot = async (imp: HeldRecord): Promise<RunningVm> => {
    const admitted = await runColdBootAdmission(imp);

    try {
      // The fresh guest writes the disk, so the memory goes before it launches, and a stop that
      // ends it can never leave a memory that a later wake loads. A boot that admission refused
      // never gets here, so its imp keeps the memory.
      await dropSleepMemory(context, imp.id);

      return await runAdmittedBoot(imp, admitted, Promise.resolve());
    } catch (error) {
      await writeColdBootFailure(imp, error);

      throw error;
    }
  };

  const writeFallbackBootRecord = async (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<Omit<ColdBootRecord, 'cause'>>,
  ): Promise<HeldRecord> => {
    try {
      return await writeColdBootRecord(imp, vm, { ...boot, cause: 'wake_fallback' });
    } catch (error) {
      await writeColdBootFailure(imp, error);

      throw error;
    }
  };

  const startImpVm: ImpVmOps['startImpVm'] = (imp, cause) => startColdImpVm(imp, cause, null);

  const startNewImpVm: ImpVmOps['startNewImpVm'] = (imp, diskReady, options = {}) =>
    startColdImpVm(imp, 'start', null, { ...options, diskReady });

  const stopImpGroup = async (imp: HeldRecord, isGraceful: boolean): Promise<void> => {
    const handle = findImpHandle(imp);

    if (handle !== null) {
      await context.vms.stopVm(handle, { isGraceful });
    }
  };

  const stopImpVm = async (imp: HeldRecord, graceful: boolean): Promise<HeldRecord> => {
    await context.memoryWarm?.stop(imp.id, 'stopped');

    try {
      await stopImpGroup(imp, graceful);
    } catch (error) {
      // the group may still hold the disk, and its handle stays on the row for the next stop
      if (imp.state === 'running') {
        holdSurvivorPool(context, imp, findImpHandle(imp));

        await updateState(imp, {
          reason: 'failed',
          state: 'error',
          vmId: imp.vmId,
          error: `could not stop: ${getErrorMessage(error)}`,
        });
      }

      throw error;
    }

    await context.cgroups.remove(imp.id);

    await dropSleepMemory(context, imp.id);

    context.admission.release(imp.id);

    return imp.state === 'stopped'
      ? imp
      : updateState(imp, { reason: 'stopped', state: 'stopped', vmId: null });
  };

  const sleepImpVm = makeSleepImpVm({
    context,
    updateState,
    writeIdentity,
    withSleepSlot: sleepSlots.run,
  });

  const removeLockedIdentityReset = async (imp: HeldRecord): Promise<HeldRecord> => {
    const updated = await removeIdentityReset(context.db, imp.id);

    return toHeldRecord(imp, updated);
  };

  const setGrowPending = async (imp: HeldRecord, isGrowPending: boolean): Promise<HeldRecord> => {
    const updated = await updateImpDisk(context.db, imp.id, {
      diskBytes: imp.diskBytes,
      isGrowPending,
    });

    return toHeldRecord(imp, updated);
  };

  const growGuestDisk = async (imp: HeldRecord): Promise<HeldRecord> => {
    try {
      const handle = findImpHandle(imp);

      if (handle === null) {
        throw new Error(`${formatImpRef(imp)} has no VM to grow into its disk`);
      }

      await context.vms.growDisk(handle, imp.diskBytes);
    } catch (error) {
      const message = getErrorMessage(error);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('the guest did not grow into its disk: {message}', { message });

      await setGrowPending(imp, true);

      if (isAgentError(error, 'AGENT_OUTDATED')) {
        throw buildAgentOutdatedApiError(
          "the disk grew, but the imp's agent is too old to grow its filesystem while it runs; its next boot does (stop and start the imp)",
        );
      }

      throw new ImpdError('INTERNAL_SERVER_ERROR', {
        message: `the disk grew, but the guest did not grow its filesystem (its next wake or boot does): ${message}`,
        cause: error,
      });
    }

    return imp.isDiskGrowPending ? setGrowPending(imp, false) : imp;
  };

  const startWake = makeWakeImpVm({
    context,
    isStopping: () => isStopping,
    updateState,
    writeIdentity,
    runFallbackBoot,
    writeFallbackBootRecord,
    growGuestDisk,
  });

  // the wake checks for a stop first, so a wake still waiting for its slot
  // when impd stops leaves its snapshot untouched
  const wakeImpVm = (imp: HeldRecord): Promise<HeldRecord> => wakeSlots.run(() => startWake(imp));

  const requireRunningImp = async (imp: HeldRecord): Promise<HeldRecord> => {
    if (imp.state === 'running') {
      return imp;
    }

    if (imp.state === 'sleeping') {
      return wakeImpVm(imp);
    }

    await context.diskBudget.requireRoom(0);

    requireTransition(imp.state, 'running', 'start');

    await requireImpImageArch(context, imp);
    await stopImpGroup(imp, false);

    return startImpVm(imp, 'start');
  };

  const haltForWatchdog = async (imp: HeldRecord, reason: string): Promise<HeldRecord> => {
    await stopImpGroup(imp, false);

    context.admission.release(imp.id);

    return updateState(imp, {
      reason: 'stopped',
      detail: { trigger: reason },
      state: 'stopped',
      vmId: null,
    });
  };

  return {
    holdSurvivor: (source) => {
      holdSurvivorPool(context, source, findImpHandle(source));
    },
    updateState,
    writeFailure,
    startImpVm,
    startNewImpVm,
    ...buildStopOperations(context.db, parts, {
      stopImpVm,
      sleepImpVm,
      haltForWatchdog,
      bootForWatchdog: (imp, reason) => startColdImpVm(imp, 'watchdog', reason),
    }),
    requireRunningImp,
    growGuestDisk,
    withSleepSlot: sleepSlots.run,
    stopVmStarts: () => {
      isStopping = true;
    },
  };
}

function writeIdentity(imp: HeldRecord, paths: ImpPaths, identity: VmIdentity): void {
  try {
    writeVmIdentity(paths, identity);
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('could not write vm.json: {error}', { error: getErrorMessage(error) });
  }
}

function countStepsMs(timings: Readonly<Record<string, number>>): number {
  return Object.values(timings).reduce((total, durationMs) => total + durationMs, 0);
}
