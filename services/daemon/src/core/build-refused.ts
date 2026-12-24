import type { Refused } from './types';

export function buildRefused(
  code: string,
  message: string,
  extra: Pick<Refused, 'data' | 'showTo'> = {},
): Refused {
  return { kind: 'refused', code, message, ...extra };
}
