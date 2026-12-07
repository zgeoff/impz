import type { ReceivedPart, StreamOutcome } from './types';

// Turns the outcome of a move stream into the answer to the request that waited on it
export function requireReceipt(outcome: StreamOutcome): ReceivedPart {
  if ('error' in outcome) {
    throw outcome.error;
  }

  return { kind: 'receipt', receipt: outcome.receipt };
}
