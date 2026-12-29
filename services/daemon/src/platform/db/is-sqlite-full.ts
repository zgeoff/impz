import { isRecord } from '@zgeoff/std';

export function isSQLiteFull(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'SQLITE_FULL';
}
