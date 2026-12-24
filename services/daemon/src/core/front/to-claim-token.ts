import { toTagged } from '@zgeoff/std';
import type { ClaimToken } from '../types';

// a feature's name holds no slash, so the first one ends it
export function toClaimToken(feature: string, key: string): ClaimToken {
  return toTagged<ClaimToken>(`${feature}/${key}`);
}

export function parseClaimToken(token: ClaimToken): { feature: string; key: string } {
  const at = token.indexOf('/');

  return { feature: token.slice(0, at), key: token.slice(at + 1) };
}
