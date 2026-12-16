import type { SendCall } from '../../imp-ops/moves/types';
import type { SendOutcome, SendPhase } from '../../platform/db/types';

// What each phase of the sender's ticket lets the receiver call, as the move design's phase table
// says
const PHASE_CALLS: Readonly<Record<SendPhase, readonly SendCall[]>> = {
  open: ['fetch', 'abort'],
  fetched: ['fetch', 'accept', 'abort', 'ask'],
  accepted: ['ask'],
  committed: ['ask', 'done'],
};

// Whether the sender's phase lets the call through. A ticket whose outcome is `aborted` lets only
// `ask` through, so the receiver learns that it must drop its copy.
export function isSendCallAllowed(
  phase: SendPhase,
  outcome: SendOutcome | null,
  call: SendCall,
): boolean {
  if (outcome === 'aborted') {
    return call === 'ask';
  }

  return PHASE_CALLS[phase].includes(call);
}
