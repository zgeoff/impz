import type { Refused } from '../tables/refused';

// work that goes on after its caller was answered
export interface Begun<T> {
  // null when the work ended without storing any, such as a stop of a stopped imp
  readonly operationID: string | null;

  // whether a repeated call found its work at the end, so the answer needs no wait
  readonly isOver?: boolean;
  readonly ended: Promise<T | Refused>;
}

// how a caller's work ended, with a failure in the words of the API
export type WorkOutcome =
  | { readonly state: 'succeeded' }
  | { readonly state: 'failed'; readonly code: string; readonly message: string };

// how work stands that a caller asked for
export type WorkState =
  | { readonly state: 'running' }
  | (WorkOutcome & { readonly endedAtMs: number });
