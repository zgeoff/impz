import {
  isLeaseVisible,
  requireLeaseHolder,
  toApiLease,
} from '../identity/auth/require-lease-holder';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { buildUnknownImp } from '../platform/principal/build-unknown-imp';
import { decide } from '../platform/principal/decide';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createLeaseRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    acquire: os.leases.acquire.handler(async (context) => {
      const input = context.input;
      const caller = context.context.caller;

      const acquired = await deps.imps.acquireLease(
        input.name,
        requireLeaseHolder(caller, context.context.principal),
        input.label,
        input.ttlSeconds,
      );

      return toApiLease(acquired.name, acquired.lease);
    }),
    renew: os.leases.renew.handler(async (context) => {
      const input = context.input;
      const caller = context.context.caller;

      const renewed = await deps.imps.renewLease(
        input.name,
        requireLeaseHolder(caller, context.context.principal),
        input.label,
        input.ttlSeconds,
      );

      return toApiLease(renewed.name, renewed.lease);
    }),
    release: os.leases.release.handler(async (context) => {
      const input = context.input;
      const caller = context.context.caller;
      const holder = requireLeaseHolder(caller, context.context.principal);

      const released = await deps.imps.releaseLease(input.name, holder, input.label);

      return { released };
    }),
    list: os.leases.list.handler(async (context) => {
      const caller = context.context.caller;
      const principal = context.context.principal;
      const name = context.input.name;
      const label = context.input.label;
      const now = context.context.nowMs;

      const records = await deps.imps.listImpRecords();

      const attributesByID = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

      // the imp that the name addresses is the one with no project
      const named = records.find((record) => record.name === name && record.project === null);

      if (name !== undefined) {
        const imp = named === undefined ? buildUnknownImp(name) : toImpAttributes(named);

        if (!isImpVisible(principal, imp, 'read', now)) {
          throw buildNotFoundError('imp', name);
        }

        const decision = decide({
          principal,
          scope: 'exec',
          target: { on: 'imps', imps: [imp], becomes: null },
          now,
        });

        if (!decision.allowed) {
          throw buildForbiddenError(decision.message, decision.reason, decision.closest);
        }

        await deps.imps.readImp(name);
      }

      const viewer = { caller, principal, nowMs: now };

      const leases = await deps.imps.listLeases();

      return leases
        .filter((each) => {
          const attributes = attributesByID.get(each.lease.impId);

          return (
            (name === undefined || each.lease.impId === named?.id) &&
            (label === undefined || each.lease.label === label) &&
            attributes !== undefined &&
            isImpVisible(principal, attributes, 'exec', now) &&
            isLeaseVisible(viewer, each.lease)
          );
        })
        .map((each) => toApiLease(each.name, each.lease));
    }),
  };
}
