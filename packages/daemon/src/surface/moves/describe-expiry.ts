import { match } from 'ts-pattern';
import type { PeerStep } from '../../imp-ops/moves/types';

// What a refusal says when a ticket's step has ended
export function describeExpiry(step: PeerStep): string {
  return match(step)
    .with('offer', 'first-part', () => 'the move ticket expired before its stream started')
    .with('commit', () => 'the commit window ended; reissue the ticket')
    .otherwise(() => 'the move ticket has expired');
}
