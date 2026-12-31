import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { writeUnknownBoot } from '../../../platform/db/list-cold-boots';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { sendPing } from '../../../vm/agent-client/send-agent-request';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { AdoptedVm } from '../../../vm/runtime/vm-runtime';
import type { HeldRecord } from '../../turns/types';
import type { MatchDependencies } from './types';

interface GuestDependencies extends Omit<MatchDependencies, 'startCounting'> {
  readonly pausedVMs: { readonly isWaiting: (impID: string) => boolean };
  readonly startCounting: (imp: HeldRecord, handle: VmHandle) => Promise<void> | void;
}

// Goes on with the guest of an imp that ran through impd's restart: its limits, its measurements
// and the boot that its agent reports.
export async function takeOverGuest(
  deps: GuestDependencies,
  imp: HeldRecord,
  vm: AdoptedVm | undefined,
): Promise<void> {
  const handle = imp.vmId === null ? null : buildFirecrackerHandle(imp.vmId);
  const isWaiting = deps.pausedVMs.isWaiting(imp.id);

  // A loaded guest may answer late, and killing it would lose its memory.
  const isReady = isWaiting || handle === null ? false : await deps.vms.probeAgent(handle);
  const reason = isWaiting ? 'paused until RAM is available' : 'the agent does not answer yet';
  const isJailed = imp.vmId !== null && imp.jailUid !== null && deps.config.jailerBin !== null;

  getImpdLogger('imps')
    .with({ imp: imp.name })
    .info('re-adopted {jailed}firecracker VM {vmId}{note}', {
      jailed: isJailed ? 'jailed ' : '',
      vmId: imp.vmId ?? 'unknown',
      note: isReady ? '' : ` (${reason})`,
    });

  if (handle === null) {
    return;
  }

  const limited = await toSettledResult(limitGuestMemory(deps, imp, handle));

  if (limited.status === 'rejected') {
    getImpdLogger('cgroup').warning('could not restore memory limit for {impId}: {error}', {
      impId: imp.id,
      error: getErrorMessage(limited.reason),
    });
  }

  if (vm?.handle.vmId === handle.vmId) {
    vm.adoptCgroup(imp);
  }

  await deps.startCounting(imp, handle);
  await deps.checkAdoptedMerge(imp, handle);

  if (isReady) {
    await writeAdoptedBoot(deps, imp, handle);
  }
}

async function limitGuestMemory(
  deps: Pick<MatchDependencies, 'host' | 'vms'>,
  imp: HeldRecord,
  handle: VmHandle,
): Promise<void> {
  if (imp.maxMemoryMib <= imp.memoryMib || deps.vms.hotplug === null) {
    return;
  }

  const memory = await toSettledResult(deps.vms.hotplug.readGuestMemory(handle));

  const pluggedMib =
    memory.status === 'fulfilled'
      ? Math.max(memory.value.pluggedMib, memory.value.requestedMib)
      : imp.maxMemoryMib - imp.memoryMib;

  deps.host.memoryLimit?.setGuestMib(imp.id, imp.memoryMib + pluggedMib, handle.vmId);
}

async function writeAdoptedBoot(
  deps: Pick<MatchDependencies, 'db' | 'now' | 'vms'>,
  imp: HeldRecord,
  handle: VmHandle,
): Promise<void> {
  try {
    const ping = await sendPing(deps.vms.dialAgent(handle));

    if (ping.bootId !== undefined) {
      await writeUnknownBoot(deps.db, imp.id, ping.bootId, new Date(deps.now()));
    }
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('could not read its boot id: {error}', { error: getErrorMessage(error) });
  }
}
