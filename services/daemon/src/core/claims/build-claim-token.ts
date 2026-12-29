import { toTagged } from '@zgeoff/std';
import type { ClaimToken } from '../write-imp/claim';

export function buildClaimToken(feature: string, key: string): ClaimToken {
  return toTagged<ClaimToken>(JSON.stringify([feature, key]));
}
