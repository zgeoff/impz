import { UNKNOWN } from './constants';
import { isRecord } from './is-record';

export function hasUnknown(value: unknown): boolean {
  if (value === UNKNOWN) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.some((entry) => hasUnknown(entry));
  }

  return isRecord(value) && Object.values(value).some((entry) => hasUnknown(entry));
}
