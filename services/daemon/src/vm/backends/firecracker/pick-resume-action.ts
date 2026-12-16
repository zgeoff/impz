import { match } from 'ts-pattern';
import type { InstanceState } from './firecracker-client';
import type { GroupRecord } from './group-record';

interface ResumeAction {
  // the call that starts or resumes the guest, or null for a guest that runs
  readonly call: 'start' | 'resume' | null;
  readonly isSealNeeded: boolean;
}

// What a resume does for a VM at a stage. A record with no stage is one that an older impd started,
// and it takes the state that Firecracker reports. A record at 'launched' takes it too: a load that
// landed before its stage did leaves a paused VM, and starting that VM again would fail.
export function pickResumeAction(
  stage: GroupRecord['stage'],
  state: InstanceState | null,
): ResumeAction {
  return match(stage)
    .with('started', () => ({ call: null, isSealNeeded: false }) as const)
    .with('launched', () =>
      state === 'Paused'
        ? ({ call: 'resume', isSealNeeded: true } as const)
        : ({ call: 'start', isSealNeeded: true } as const),
    )
    .with('paused', () => ({ call: 'resume', isSealNeeded: false }) as const)
    .with('loaded', () => ({ call: 'resume', isSealNeeded: true }) as const)
    .with(undefined, () =>
      match(state)
        .with('Not started', () => ({ call: 'start', isSealNeeded: true }) as const)
        .with('Paused', () => ({ call: 'resume', isSealNeeded: true }) as const)
        .with('Running', () => ({ call: null, isSealNeeded: false }) as const)
        .with(null, () => {
          throw new Error('the VM does not report its state');
        })
        .exhaustive(),
    )
    .exhaustive();
}
