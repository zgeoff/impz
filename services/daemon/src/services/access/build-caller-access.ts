import type { PartCaller, Principal } from '../../api/types';
import { buildImpsTarget } from './build-imps-target';
import { decide } from './principal/decide';
import { toAccessRefusal } from './to-access-refusal';

export function buildCallerAccess(principal: Readonly<Principal>): PartCaller['access'] {
  const decideImp: PartCaller['access']['decideImp'] = (imp, need, now) =>
    toAccessRefusal(
      decide({
        principal,
        scope: need === 'copy' ? 'manage' : need,
        target: buildImpsTarget([imp], need === 'copy', null),
        now,
      }),
    );

  return {
    decideImp,
    canSee: (imp, now) => !imp.isHidden && decideImp(imp, 'read', now) === null,
    isHostReader: (now) =>
      decide({ principal, scope: 'read', target: { on: 'host' }, now }).allowed,
    isHostManager: (now) =>
      decide({ principal, scope: 'manage', target: { on: 'host' }, now }).allowed,
  };
}
