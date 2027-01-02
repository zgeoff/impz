import { formatImpRef } from '@impz/api';
import type { ColdBootCause } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { createSemaphore } from '@impz/shared/limits/semaphore';
import { toSettledResult } from '@zgeoff/std';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { findSurvivor } from '../../../vm/runtime/find-survivor';
import { checkHeldClaim } from '../../claims/check-held-claim';
import type { SlotAddress } from '../../drivers/network/derive-slot-address';
import { pickColdBootLink } from '../../drivers/network/pick-cold-boot-link';
import type { HugePages, RunningVm } from '../../drivers/vm/types';
import { buildVmId } from '../../drivers/vm/vm-handle';
import { buildStoppingRefusal } from '../../errors/build-stopping-refusal';
import { RefusalError } from '../../errors/refusal-error';
import { requireTransition } from '../../state/require-transition';
import type { ObservedImpFact, WriteWithFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';
import { writeBootIdentity } from '../boot/write-boot-identity';
import type { ColdBootRecord } from '../boot/write-boot-identity';
import { runAfterBoot } from '../hooks/run-after-boot';
import type { TemplateFiles } from '../templates/boot-templates';
import type { BootParent } from '../vms/types';
import { admitColdVm } from './admit-cold-vm';
import { buildRebootNeededRefusal } from './build-reboot-needed-refusal';
import { getColdPoolCharge } from './get-pool-charge-mib';
import { holdColdTemplate } from './hold-cold-template';
import { pickColdPages, readPageSettings } from './pick-huge-pages';
import { pickTemplatesOffReason } from './pick-templates-off-reason';
import { requireImpImageArch } from './require-imp-image-arch';
import { requireNoOopsHold } from './require-no-oops-hold';
import { setUpBootLease } from './set-up-boot-lease';
import { setUpColdBootLease } from './set-up-cold-boot-lease';
import { startColdVm } from './start-cold-vm';
import type { ColdBootLeasePurpose, NewStartOptions, StartDependencies, Starts } from './types';

interface AdmittedStart {
  readonly vmId: string;
  readonly address: SlotAddress;
  readonly hugePages: HugePages;
  readonly admitStarted: number;
  readonly isResumed: boolean;
  readonly signal?: AbortSignal | undefined;
}

// A template restore reads its memory file in; past a few at once they slow each other more than
// they gain.
const RESTORE_CONCURRENCY = 4;

export function createStarts(deps: Readonly<StartDependencies>): Starts {
  const templateSlots = createSemaphore(RESTORE_CONCURRENCY);

  const admitPages = (
    imp: HeldRecord,
    vmID: string,
    maySleepImps: boolean,
    signal?: AbortSignal,
  ): Promise<HugePages> =>
    admitColdVm(deps, imp, vmID, {
      ...pickColdPages(readPageSettings(deps), imp),
      maySleepImps,
      signal,
      getPoolCharge: getColdPoolCharge,
    });

  // gates a start and asks for its RAM, and takes nothing back when it is refused
  const admitStart = async (
    imp: HeldRecord,
    options: Pick<NewStartOptions, 'isResumed' | 'signal'> = {},
  ): Promise<AdmittedStart> => {
    if (deps.isStopping()) {
      throw new RefusalError(buildStoppingRefusal());
    }

    await requireNoOopsHold(deps, imp);

    const address = deps.findAddress(imp.slot);
    const admitStarted = performance.now();
    const vmId = buildVmId();

    const hugePages = await admitPages(imp, vmId, options.isResumed !== true, options.signal);

    return {
      vmId,
      address,
      hugePages,
      admitStarted,
      isResumed: options.isResumed === true,
      signal: options.signal,
    };
  };

  // Records the lease of an admitted start and asks the parts, and returns the launch. A start that
  // a part refuses gives its RAM back and changes nothing of the imp. The caller records any other
  // failure of the set-up, so the launch throws it.
  const prepareLaunch = async (
    imp: HeldRecord,
    admitted: Readonly<AdmittedStart>,
    options: Readonly<{ diskReady?: Promise<unknown>; replacedVM?: string }> = {},
    parent?: BootParent & { skipTemplate: boolean },
  ): Promise<() => Promise<RunningVm>> => {
    const setupStarted = performance.now();
    const loadBefore = deps.host.hostLoad?.read() ?? null;

    // A memory snapshot loads only with the disk it was taken with, and the fresh guest writes that
    // disk. The memory goes last before the launch, so an imp whose start is refused keeps it, and
    // no later wake can load it. The boot of a restore has no memory left to drop.
    const dropMemory = async (template: TemplateFiles | null): Promise<void> => {
      if (parent === undefined || parent.step === 'halt') {
        await deps.dropMemory(imp.id, template);
      }
    };

    const setup = await toSettledResult(setUpNetwork(imp, admitted, parent?.skipTemplate === true));

    if (setup.status === 'rejected') {
      return async () => {
        await dropMemory(null);

        throw setup.reason;
      };
    }

    const booting = setup.value;

    try {
      await deps.startHooks.requireStart(imp, admitted.signal);
    } catch (error) {
      deps.admission.endStart(admitted.vmId);

      if (booting.template !== null) {
        await deps.templates?.release(booting.template, imp.id);
      }

      throw error;
    }

    const hostSteps = {
      admit: Math.round(setupStarted - admitted.admitStarted),
      setup: Math.round(performance.now() - setupStarted),
    };

    return async () => {
      await dropMemory(booting.template);

      return startColdVm(deps, {
        vmId: admitted.vmId,
        ...(parent && { parent }),
        ...(options.replacedVM !== undefined && { replacedVM: options.replacedVM }),
        imp,
        paths: deps.findPaths(imp.id),
        lease: booting.lease,
        template: booting.template,
        admitKernel: (vmID) => admitPages(imp, vmID, !admitted.isResumed, admitted.signal),
        setUpKernelLease: async () => {
          if (deps.faults.findEnd(imp.id)?.kind === 'boot') {
            throw new RefusalError(buildRebootNeededRefusal(formatImpRef(imp)));
          }

          const lease = await booting.setUpLease('kernel');

          // the new lease may have replaced the one that the parts agreed to
          await deps.startHooks.requireStart(imp, admitted.signal);

          return lease;
        },
        runRestore: templateSlots.run,
        hugePages: admitted.hugePages,
        hostSteps,
        loadBefore,
        diskReady: options.diskReady ?? Promise.resolve(),
      });
    };
  };

  const setUpNetwork = async (
    imp: HeldRecord,
    admitted: Readonly<AdmittedStart>,
    skipTemplate: boolean,
  ) => {
    const isNetnsOn = deps.config.guestNetns !== null;
    const link = pickColdBootLink(isNetnsOn, admitted.address.guestIp6 !== null, admitted.address);

    // the template is chosen before the lease, because a restore needs a `claiming` one
    const template = skipTemplate ? null : await holdColdTemplate(deps, imp, admitted.hugePages);

    const setUpLease = (purpose: ColdBootLeasePurpose) =>
      setUpColdBootLease(deps, imp, { purpose, link, address: admitted.address });

    // the boot attaches to the lease that this setup ends with: the one it kept or the one it made
    const booting = await setUpBootLease(
      {
        releaseTemplate: async (files) => {
          await deps.templates?.release(files, imp.id);
        },
      },
      imp,
      template,
      setUpLease,
    );

    return { ...booting, setUpLease };
  };

  const prepareFact = async (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<ColdBootRecord>,
  ): Promise<ObservedImpFact> => {
    await deps.observeGuest(imp, vm.handle);

    return writeBootIdentity(imp, deps, vm, boot);
  };

  const writeStarted = async (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<ColdBootRecord>,
  ): Promise<HeldRecord> => {
    const fact = await prepareFact(imp, vm, boot);
    const running = await deps.updateState(imp, fact);

    if (running.isIdentityResetPending) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('the identity reset did not finish ({identityReset}); the next boot tries again', {
          identityReset: vm.identityReset ?? 'no report',
        });
    }

    return runAfterBoot(deps, imp);
  };

  const writeFailure = async (
    imp: HeldRecord,
    error: unknown,
    failed: Readonly<{ vmID: string; started?: RunningVm | null; writeAlso?: WriteWithFact }>,
  ): Promise<void> => {
    const started = failed.started ?? null;
    const reported = findSurvivor(error);
    const failedVMID = started?.handle.vmId ?? failed.vmID;
    const isEnded = reported === null && deps.admission.endStart(failedVMID);
    const survivorID = isEnded ? null : (reported?.vmId ?? failedVMID);

    if (survivorID !== null) {
      deps.holdSurvivor(imp, survivorID, started?.hugePages);
    }

    const message = getErrorMessage(error);

    getImpdLogger('imps').with({ imp: imp.name }).info('{message}', { message });

    await deps.updateState(
      imp,
      { kind: 'failed', survivor: survivorID, error: message.split('\n')[0] ?? '' },
      failed.writeAlso,
    );
  };

  const runStart = async (
    imp: HeldRecord,
    options: Readonly<{ diskReady?: Promise<unknown>; replacedVM?: string } & NewStartOptions> = {},
  ): Promise<HeldRecord> => {
    const admitted = await admitStart(imp, options);
    const launch = await prepareLaunch(imp, admitted, options);

    let started: RunningVm | null = null;

    try {
      started = await launch();

      return await writeStarted(imp, started, buildBootRecord(deps.config, 'start'));
    } catch (error) {
      if (options.stopping?.aborted === true) {
        throw error;
      }

      const writeAlso = await options.prepareFailure?.(error);

      await writeFailure(imp, error, {
        vmID: admitted.vmId,
        started,
        ...(writeAlso !== undefined && { writeAlso }),
      });

      throw error;
    }
  };

  const startHalted = async (imp: HeldRecord): Promise<HeldRecord> => {
    await deps.diskBudget.requireRoom(0);

    requireTransition(imp.state, 'running', 'start');

    await requireImpImageArch(deps, imp);

    await deps.stopVM(imp);

    if (imp.vmId === null) {
      return runStart(imp);
    }

    const exit: ObservedImpFact =
      imp.state === 'error' ? { kind: 'survivor-exited', vmID: imp.vmId } : { kind: 'stopped' };

    const cleared = await deps.updateState(imp, exit);

    return runStart(cleared, { replacedVM: imp.vmId });
  };

  return {
    startImp: async (imp) => {
      const unheld = await checkHeldClaim(deps.db, imp, 'run');

      if (unheld !== null) {
        throw new RefusalError(unheld);
      }

      if (imp.state === 'running') {
        return imp;
      }

      if (imp.state === 'sleeping') {
        return deps.wakeImp(imp);
      }

      return startHalted(imp);
    },
    startNewImp: (imp, diskReady, options) => runStart(imp, { ...options, diskReady }),
    startFallback: async (imp) => {
      const admitted = await admitStart(imp);
      const launch = await prepareLaunch(imp, admitted);

      try {
        return await launch();
      } catch (error) {
        await writeFailure(imp, error, { vmID: admitted.vmId });

        throw error;
      }
    },
    writeFallback: async (imp, vm, boot) => {
      try {
        return await writeStarted(imp, vm, { ...boot, cause: 'wake_fallback' });
      } catch (error) {
        await writeFailure(imp, error, { vmID: vm.handle.vmId, started: vm });

        throw error;
      }
    },
    prepareChildBoot: async (imp, parent, skipTemplate, options) => {
      const admitted = await admitStart(imp, options);
      const launch = await prepareLaunch(imp, admitted, {}, { ...parent, skipTemplate });

      return { vmID: admitted.vmId, launch };
    },
    finishChildBoot: (imp, vm, cause, reason) =>
      prepareFact(imp, vm, buildBootRecord(deps.config, cause, reason)),
  };
}

function buildBootRecord(
  config: Parameters<typeof pickTemplatesOffReason>[0],
  cause: Exclude<ColdBootCause, 'recovery' | 'unknown'>,
  reason?: string,
): ColdBootRecord {
  return { cause, reason: reason ?? pickTemplatesOffReason(config), fallback: null };
}
