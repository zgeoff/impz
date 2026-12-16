import { match } from 'ts-pattern';
import type { InstanceState } from '../backends/firecracker/firecracker-client';
import type { VmPhase } from './vm-runtime';

// What Firecracker's state says of a VM whose process lives.
export function pickPhase(state: InstanceState | null): VmPhase {
  return match(state)
    .with(null, () => 'unresponsive' as const)
    .with('Not started', () => 'launched' as const)
    .with('Running', () => 'running' as const)
    .with('Paused', () => 'paused' as const)
    .exhaustive();
}
