import type { ImpAttributes, Scope } from '@impz/api';
import type { Principal } from '../../../platform/caller/types';
import { decide } from './decide';

export function isImpVisible(
  principal: Readonly<Principal>,
  imp: Readonly<ImpAttributes>,
  scope: Scope,
  nowMs: number,
): boolean {
  return decide({
    principal,
    scope,
    target: { on: 'imps', imps: [imp], becomes: null },
    now: nowMs,
  }).allowed;
}
