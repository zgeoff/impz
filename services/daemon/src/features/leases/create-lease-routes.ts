import { leasesContract } from '@impz/api';
import { implement } from '@orpc/server';
import { buildRefused } from '../../core/build-refused';
import type { Call, RouteContext } from '../../core/types';
import type { Leases } from './create-leases';
import { isLeaseVisible, toApiLease } from './to-lease-summary';
import type { LeaseHolder } from './types';

export function createLeaseRoutes(leases: Leases) {
  const os = implement(leasesContract).$context<RouteContext>();

  return {
    acquire: os.acquire.handler(async (options) => {
      const call = options.context.call;
      const input = options.input;

      const acquired = await leases.acquireLease(
        call.requireAsk('name', input.name),
        requireLeaseHolder(call),
        input.label,
        input.ttlSeconds,
      );

      const taken = call.requireAllowed(acquired);

      return toApiLease(taken.imp.name, taken.lease);
    }),
    renew: os.renew.handler(async (options) => {
      const call = options.context.call;
      const input = options.input;

      const renewed = await leases.renewLease(
        call.requireAsk('name', input.name),
        requireLeaseHolder(call),
        input.label,
        input.ttlSeconds,
      );

      const taken = call.requireAllowed(renewed);

      return toApiLease(taken.imp.name, taken.lease);
    }),
    release: os.release.handler(async (options) => {
      const call = options.context.call;
      const input = options.input;
      const holder = requireLeaseHolder(call);

      const released = await leases.releaseLease(
        call.requireAsk('name', input.name),
        holder,
        input.label,
      );

      return { released: call.requireAllowed(released) };
    }),
    list: os.list.handler(async (options) => {
      const call = options.context.call;
      const input = options.input;

      await call.requireLive();

      const named =
        input.name === undefined ? null : await call.requireReachableImp(input.name, 'exec');

      const listed = await leases.listLeases();

      return listed
        .filter(
          (each) =>
            (named === null || each.imp.id === named.id) &&
            (input.label === undefined || each.lease.label === input.label) &&
            call.caller.canReach(each.imp, 'exec') &&
            isLeaseVisible(call.caller, each.lease),
        )
        .map((each) => toApiLease(each.imp.name, each.lease));
    }),
  };
}

export interface HoldInput {
  readonly name: string;
  readonly seconds: number;
}

// imps.hold, which the API keeps beside the other calls on one imp
export async function runHold(leases: Leases, call: Call, input: HoldInput): Promise<void> {
  const held = await leases.holdImp(
    call.requireAsk('name', input.name),
    requireLeaseHolder(call),
    input.seconds,
  );

  call.requireAllowed(held);
}

function requireLeaseHolder(call: Call): LeaseHolder {
  const caller = call.caller;

  if (caller.owner !== null) {
    return { ...caller.owner, isOwnerOf: caller.isOwnerOf };
  }

  return call.requireAllowed<LeaseHolder>(
    buildRefused(
      'FORBIDDEN',
      `${caller.name} has no stable identity, so it cannot hold a lease; use a token`,
    ),
  );
}
