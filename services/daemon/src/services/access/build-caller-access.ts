import type { PartCaller } from '../../api/types';
import type { Principal } from '../../platform/caller/types';
import { decide } from './principal/decide';
import { toAccessRefusal } from './to-access-refusal';

export function buildCallerAccess(principal: Readonly<Principal>): PartCaller['access'] {
  const decideImp: PartCaller['access']['decideImp'] = (imp, scope, now) =>
    toAccessRefusal(
      decide({ principal, scope, target: { on: 'imps', imps: [imp], becomes: null }, now }),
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
