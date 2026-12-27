import { ImpSchema, parseImpRef } from '@impz/api';
import type { ApiPart } from '../api/types';
import {
  isLeaseVisible,
  requireLeaseHolder,
  toApiLease,
  toLeaseSummary,
} from '../identity/auth/require-lease-holder';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { decide } from '../platform/principal/decide';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { buildNamedAttributes } from './require-call-access';
import { requireWriteTarget } from './require-resolved-imp';

export function createLeaseRoutes(os: RpcImplementer, deps: RouterDeps) {
  const part: ApiPart = {
    name: 'leases',
    impFields: {
      names: ['leases'],
      readEvent: async (ids) => {
        const rows = await deps.imps.readLeases(ids);

        return new Map(
          ids.map((id) => [id, { leases: { leases: [], otherCount: rows.get(id)?.length ?? 0 } }]),
        );
      },
      read: async (imps, caller) => {
        const rows = await deps.imps.readLeases(imps.map((imp) => imp.id));

        const viewer = { principal: caller.principal, nowMs: deps.now() };

        return new Map(
          imps.map((imp) => [
            imp.id,
            {
              leases: toLeaseSummary(viewer, imp.name, rows.get(imp.id) ?? []),
            },
          ]),
        );
      },
    },
  };

  const routes = {
    acquire: os.leases.acquire.handler(async (context) => {
      const input = context.input;

      const acquired = await deps.imps.acquireLease(
        requireWriteTarget(context.context, 'name', input.name),
        requireLeaseHolder(context.context.principal),
        input.label,
        input.ttlSeconds,
      );

      return toApiLease(acquired.name, acquired.lease);
    }),
    renew: os.leases.renew.handler(async (context) => {
      const input = context.input;

      const renewed = await deps.imps.renewLease(
        requireWriteTarget(context.context, 'name', input.name),
        requireLeaseHolder(context.context.principal),
        input.label,
        input.ttlSeconds,
      );

      return toApiLease(renewed.name, renewed.lease);
    }),
    release: os.leases.release.handler(async (context) => {
      const input = context.input;
      const holder = requireLeaseHolder(context.context.principal);

      const released = await deps.imps.releaseLease(
        requireWriteTarget(context.context, 'name', input.name),
        holder,
        input.label,
      );

      return { released };
    }),
    list: os.leases.list.handler(async (context) => {
      await context.context.requireLive();

      const principal = context.context.principal;
      const name = context.input.name;
      const label = context.input.label;
      const now = context.context.nowMs;

      const records = await deps.imps.listImpRecords();

      const attributesByID = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

      const ref = name === undefined ? null : parseImpRef(name);
      const named = ref === null ? undefined : await deps.imps.readImpRecordByRef(ref);

      if (name !== undefined) {
        const imp = buildNamedAttributes(name, ref, named);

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

        if (named === undefined) {
          throw buildNotFoundError('imp', name);
        }
      }

      const viewer = { principal, nowMs: now };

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

  return { routes, part, declaration: { impFields: { leases: ImpSchema.shape.leases } } };
}
