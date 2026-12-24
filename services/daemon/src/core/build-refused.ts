import type { Refused } from './types';

export function buildRefused(code: string, message: string, data?: unknown): Refused {
  return { kind: 'refused', code, message, ...(data !== undefined && { data }) };
}
