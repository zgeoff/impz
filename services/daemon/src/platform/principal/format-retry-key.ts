import type { PrincipalId } from '@impz/api';

// A retry key belongs to its caller, so one caller's key never names another's operation
export function formatRetryKey(id: Readonly<PrincipalId>, retryKey: string): string {
  return JSON.stringify([id.iss, id.sub, retryKey]);
}
