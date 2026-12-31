import { match } from 'ts-pattern';
import type { VmPhase } from '../../core/drivers/vm/types';
import type { InstanceState } from '../backends/firecracker/firecracker-client';

// What Firecracker's state says of a VM whose process lives.
export function pickPhase(state: InstanceState | null): VmPhase {
  return match(state)
    .with(null, () => 'unresponsive' as const)
    .with('Not started', () => 'launched' as const)
    .with('Running', () => 'running' as const)
    .with('Paused', () => 'paused' as const)
    .exhaustive();
}
