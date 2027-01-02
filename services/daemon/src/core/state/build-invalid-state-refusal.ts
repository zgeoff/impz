import type { ImpState } from '@impz/api';
import { buildRefused } from '../tables/refused';
import type { Json } from '../tables/types';

// `details` joins the data that a caller reads beside the message
export function buildInvalidStateRefusal(
  state: ImpState,
  allowed: readonly ImpState[],
  action: string,
  details: Readonly<Record<string, Json>> = {},
) {
  return buildRefused(
    'INVALID_STATE',
    `cannot ${action} an imp that is ${state} (allowed: ${allowed.join(', ')})`,
    { state, allowed: [...allowed], ...details },
  );
}
