import { getErrorMessage } from '@impz/shared';
import type { ObservedImpFact } from '../../core/state/types';
import type { HeldRecord } from '../../core/turns/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { dropSleepMemory } from './drop-sleep-memory';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpContext } from './imp-context';

interface FailureParts {
  readonly context: ImpContext;
  readonly updateState: (imp: HeldRecord, change: Readonly<ObservedImpFact>) => Promise<HeldRecord>;
}

// What a failed memory fork leaves of its source's row. A source that resumed keeps running. One
// that would neither resume nor stop may hold the disk, so its row goes to error with the VM. One
// whose VM the fork's undo stopped is a stopped imp.
export async function writeForkedSourceFailure(
  parts: Readonly<FailureParts>,
  source: HeldRecord,
  handle: VmHandle,
  error: unknown,
): Promise<void> {
  const context = parts.context;

  if (error instanceof VmSurvivedError) {
    const message = error.message.split('\n')[0] ?? '';

    getImpdLogger('imps')
      .with({ imp: source.name })
      .warning('could not stop the VM after a failed fork: {message}', { message });

    holdSurvivorPool(context, source, handle);

    await parts.updateState(source, {
      kind: 'failed',
      survivor: error.vmId,
      error: `could not stop: ${message}`,
    });

    return;
  }

  const isAlive = await context.vms.probeVm(handle);

  if (isAlive) {
    return;
  }

  if (!context.vms.probeVmGone(source.id, handle.vmId)) {
    holdSurvivorPool(context, source, handle);

    await parts.updateState(source, {
      kind: 'failed',
      survivor: handle.vmId,
      error: `could not confirm VM exit after a failed fork: ${getErrorMessage(error)}`,
    });

    return;
  }

  getImpdLogger('imps')
    .with({ imp: source.name })
    .warning('its VM stopped after a failed fork: {error}', { error: getErrorMessage(error) });

  await dropSleepMemory(context, source.id);

  await parts.updateState(source, {
    kind: 'stopped',
    unexpected: true,
    trigger: 'memory fork',
  });
}
