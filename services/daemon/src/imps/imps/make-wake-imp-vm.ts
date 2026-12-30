import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { OOM_KILL_TRIGGER } from '../../core/state/constants';
import { hasKernelFault } from '../../core/state/decide-imp-change';
import type { ObservedImpFact } from '../../core/state/types';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { readImpById, removeTrustPending, updateImpActivity } from '../../platform/db/list-imps';
import { buildStoppingError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildUffdDeviceError } from '../../vm/imps-contract/build-uffd-device-error';
import { isOrdinaryBudgetError } from '../../vm/imps-contract/ram-budget-error';
import type { Fallback } from '../../vm/imps-contract/types';
import { buildVmId } from '../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { formatUnusableMemory } from '../../vm/runtime';
import type { WakeAdmission, WakeRequest } from '../../vm/runtime/types';
import type { RunningVm } from '../../vm/runtime/vm-runtime';
import { toMemoryIdentity } from '../../vm/sleep/to-memory-identity';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { VmIdentity } from '../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { buildPlacement } from './build-placement';
import { checkMergeFlag } from './check-merge-flag';
import { dialImpAgent } from './dial-imp-agent';
import { dropSleepMemory } from './drop-sleep-memory';
import { findImpHandle } from './find-imp-handle';
import { formatPageHandler } from './format-page-handler';
import { formatTimings } from './format-timings';
import { findElasticPoolMib, getPoolChargeMib } from './get-pool-charge-mib';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpContext } from './imp-context';
import { pickHugePages } from './pick-huge-pages';
import { pickWakeHugePages } from './pick-wake-huge-pages';
import { startCounting } from './read-running-imp-usage';
import { requireImpImageArch } from './require-imp-image-arch';
import { requireNoOopsHold } from './require-no-oops-hold';
import { setUpWakeLease } from './set-up-wake-lease';

interface WakeDeps {
  readonly context: ImpContext;

  readonly isStopping: () => boolean;
  readonly updateState: (imp: HeldRecord, change: Readonly<ObservedImpFact>) => Promise<HeldRecord>;
  readonly writeIdentity: (imp: HeldRecord, paths: ImpPaths, identity: VmIdentity) => void;
  readonly runFallbackBoot: (imp: HeldRecord) => Promise<RunningVm>;
  readonly writeFallbackBootRecord: (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<{ reason: string; fallback: Fallback }>,
  ) => Promise<HeldRecord>;
  readonly growGuestDisk: (imp: HeldRecord) => Promise<HeldRecord>;
}

export function makeWakeImpVm(deps: WakeDeps): (imp: HeldRecord) => Promise<HeldRecord> {
  const context = deps.context;
  const updateState = deps.updateState;
  const growGuestDisk = deps.growGuestDisk;

  const wakeImpVm = async (imp: HeldRecord): Promise<HeldRecord> => {
    if (deps.isStopping()) {
      throw buildStoppingError();
    }

    await requireNoOopsHold(context, imp);
    await requireImpImageArch(context, imp);

    await context.memoryWarm?.stop(imp.id, 'woke');

    const paths = context.findPaths(imp.id);

    const memory = await context.sleepMemory.read(imp.id);

    const meta = memory?.meta ?? null;

    // A fork's first wake restores memory that holds the source's identity, so it needs a claim, and
    // a guest in a jail and a namespace to keep the source's path to its drive and socket. Without
    // either, the memory is given up and the guest boots fresh.
    const forkMeta = meta?.fork;

    const canRestoreFork =
      forkMeta === undefined ||
      (context.config.guestNetns !== null && context.config.jailerBin !== null);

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
    const hugePages = pickWakeHugePages(meta?.hugePages, context.config.hugePages !== null);

    // the imp as its last state change left it, for the boot that follows a fallback
    let current = imp;
    let isBooting = false;
    let hasGrant = false;
    const started = performance.now();

    const bootFresh = async (fallback: Fallback, vmID?: string): Promise<RunningVm> => {
      const reason = formatFallbackReason(fallback);

      const isLoadFailure =
        fallback.reason.code === 'load-failed' || fallback.reason.code === 'wrong-guest';

      if (isLoadFailure) {
        getImpdLogger('imps').with({ imp: imp.name }).warning('{reason}; booting cold', { reason });

        if (vmID !== undefined) {
          if (!context.vms.probeVmGone(imp.id, vmID)) {
            throw new VmSurvivedError(0, 'Cannot confirm exit after waking the VM', vmID);
          }

          context.admission.release(vmID);
        } else if (hasGrant && context.admission.cancelStart(vmId)) {
          hasGrant = false;
        }
      } else {
        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('cold boot instead of a wake: {reason}', { reason });
      }

      // A load that reached resume ran the guest, whose VM is gone, so the imp is stopped. A load
      // that never reached it leaves the imp asleep with its memory, for a boot that admission
      // refuses.
      const observed = context.faults.findEnd(imp.id);
      const end = observed?.vmID === vmID ? observed : undefined;

      if (end?.committed !== undefined) {
        context.faults.forgetEnd(imp.id);

        current = toHeldRecord(imp, end.committed);

        await requireNoOopsHold(context, current);
      }

      let fault = end?.fault ?? null;

      if (end === undefined && vmID !== undefined) {
        context.faults.sampleKernelFault(imp, vmID);

        fault = context.faults.readVMFault(imp, vmID);
      }

      const unexpected = end?.unexpected ?? false;
      const held = hasKernelFault(fault, vmID ?? null, unexpected);

      if (isLoadFailure && (!fallback.isMemoryKept || held)) {
        current = await updateState(imp, {
          kind: 'fallback',
          trigger: reason,
          vmID: vmID ?? null,
          fault,
          unexpected,
          keepMemory: fallback.isMemoryKept,
        });

        if (!fallback.isMemoryKept) {
          await dropSleepMemory(context, imp.id);
        }
      }

      isBooting = true;

      return deps.runFallbackBoot(current);
    };

    // The wake keeps the memory's files for its guest, which builds its next diff on them. A wake
    // that ends with no guest from this memory lets the hold go again.
    if (memory !== null) {
      await context.sleepMemory.hold(imp.id, memory);
    }

    const vmId = buildVmId();

    const request: WakeRequest = {
      vmId,
      ...buildPlacement(imp),
      setUpLease: () => setUpWakeLease(context, imp, leaseState),
      readOnlyFiles: meta?.systemDrivePath === undefined ? [] : [meta.systemDrivePath],
      ...(hugePages !== null && { hugePages }),
      memory: meta === null || !canRestoreFork ? undefined : toMemoryIdentity(meta),
      fork: forkMeta === undefined ? null : { sourceDiskPath: forkMeta.sourceDiskPath },

      // the first wake of a memory that a move brought
      isVsockOverridden: imp.isTrustPending,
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

      if (hugePages === '2M' && !context.probeUffdDevice()) {
        throw buildUffdDeviceError();
      }

      // a wake that cannot have its cgroup is refused before admission can sleep other imps for it
      context.vms.setupCgroup(buildPlacement(imp));

      const elasticPoolMib = findElasticPoolMib(imp, hugePages, meta.pluggedMib);

      try {
        await context.admission.admit({
          vmId,
          id: imp.id,
          name: imp.name,
          reserveMib: Math.max(meta.ramMib, context.config.wakeReserveMib),
          memoryMib: imp.maxMemoryMib,
          hugePagesMib: getPoolChargeMib(imp, hugePages),
          ...(elasticPoolMib !== undefined && { elasticPoolMib }),
        });
      } catch (error) {
        if (!isOrdinaryBudgetError(error) || !canBootOnPool(imp)) {
          throw error;
        }

        return { kind: 'no-room', detail: getErrorMessage(error) };
      }

      hasGrant = true;

      return { kind: 'admitted' };
    };

    const wake = async () => {
      if (context.vms.readWakeRefusal(request) !== null) {
        return context.vms.wakeVm(request);
      }

      const admission = await ask();

      return context.vms.wakeVm({ ...request, admission });
    };

    const outcome = await wake().catch(async (error: unknown) => {
      // the boot reports its own failures
      if (isBooting) {
        throw error;
      }

      let failure = error;

      if (hasGrant && !(error instanceof VmSurvivedError) && !context.admission.cancelStart(vmId)) {
        if (context.vms.probeVmGone(imp.id, vmId)) {
          context.admission.release(vmId);
        } else {
          failure = new VmSurvivedError(0, `Cannot confirm exit after waking VM ${vmId}`, vmId);
        }
      }

      if (failure instanceof VmSurvivedError) {
        holdSurvivorPool(context, imp, findImpHandle(failure));
      }

      await context.sleepMemory.release(imp.id);

      // a VM that will not die may hold the disk, so the imp goes to error with its snapshot, and
      // its row names the survivor
      if (failure instanceof VmSurvivedError) {
        const message = failure.message.split('\n')[0] ?? '';

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .warning('could not stop the woken VM: {message}', { message });

        await updateState(imp, {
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
      return deps.writeFallbackBootRecord(current, outcome.vm, {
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
    await updateImpActivity(context.db, imp.id, new Date(context.now()));

    if (woken.bootId !== undefined) {
      await writeUnknownBoot(context.db, imp.id, woken.bootId, new Date(context.now()));
    }

    // the wake committed the row as running, in the step that saw the guest answer
    const record = await readImpById(context.db, imp.id);

    invariant(record !== undefined, `imp ${imp.id} vanished while its wake ran`);

    const running = toHeldRecord(imp, record);
    const trusted = running.isTrustPending ? await applyPendingTrust(running) : running;

    if (!trusted.isDiskGrowPending) {
      return trusted;
    }

    return growGuestDisk(trusted).catch(() => trusted);
  };

  const applyPendingTrust = async (imp: HeldRecord): Promise<HeldRecord> => {
    try {
      const env = await context.readExecEnv(imp, dialImpAgent(context.vms, imp));

      if (env.kind === 'untrusted') {
        logTrustFailure(imp, env.detail);

        return imp;
      }

      const trusted = await removeTrustPending(context.db, imp.id);

      return toHeldRecord(imp, trusted);
    } catch (error) {
      logTrustFailure(imp, getErrorMessage(error));

      return imp;
    }
  };

  // Never an elastic imp: a wake that admission refuses keeps its processes asleep.
  const canBootOnPool = (imp: HeldRecord): boolean =>
    pickHugePages(
      {
        isOn: context.config.hugePages !== null,
        isElasticTransparent: false,
        isElasticPool: false,
      },
      imp,
    ) === '2M';

  // the guest left its 2 MiB pages behind, and holds no pool pages from here on
  const writeHostPagesIdentity = (imp: HeldRecord, paths: ImpPaths): void => {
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

function logTrustFailure(imp: HeldRecord, error: string): void {
  getImpdLogger('imps')
    .with({ imp: imp.name })
    .warning('broker CA after the wake: {error}', { error });
}
