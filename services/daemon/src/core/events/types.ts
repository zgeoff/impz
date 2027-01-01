import type { Refused } from '../tables/refused';

// work that goes on after its caller was answered
export interface Begun<T> {
  // null when the work ended without storing any, such as a stop of a stopped imp
  readonly operationID: string | null;
  readonly ended: Promise<T | Refused>;
}
