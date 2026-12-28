import type { Operation } from '@impz/durable';
import type { VmPhase } from '../../../vm/runtime/vm-runtime';
import type { HeldRecord } from '../../turns/types';

interface BootEvidence {
  readonly state: HeldRecord['state'];
  readonly phase: VmPhase | null;
  readonly child: {
    readonly state: Operation['state'] | 'missing';
    readonly template: boolean;
    readonly code: string | null;
  } | null;
}

export function pickRestoreBoot(evidence: BootEvidence) {
  const child = evidence.child;
  const phase = evidence.phase;

  if (child === null) {
    if (phase === null) {
      return 'launch';
    }

    return phase === 'running' && evidence.state === 'running' ? 'keep' : 'stop';
  }

  if (child.state === 'queued' || child.state === 'running') {
    return 'wait';
  }

  if (child.state === 'succeeded' && phase === 'running') {
    return 'adopt';
  }

  if (phase !== 'gone') {
    return 'survivor';
  }

  if (child.state === 'failed') {
    if (child.code === 'admission_lost') {
      return 'refused';
    }

    if (child.template && (child.code === 'step_failed' || child.code === 'interrupted')) {
      return 'kernel';
    }
  }

  return 'fail';
}
