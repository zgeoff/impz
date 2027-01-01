import type { Handlers, PartCaller } from '../../api/types';
import { buildGoneRefusal } from './build-gone-refusal';
import type { EgressService } from './egress-service';
import type { NetworkService } from './network-service';
import type { PolicyStore } from './types';

export interface NetworkPolicyCalls {
  readonly egress: Pick<EgressService, 'setPolicy' | 'start'>;
  readonly networks: Omit<NetworkService, 'checkNetworks'>;
  readonly store: Pick<PolicyStore, 'readSlot'>;
  readonly nowMs: () => number;
}

export function createNetworkPolicyPart(calls: NetworkPolicyCalls) {
  const networks = calls.networks;

  const procedures: Handlers<'network-policy'> = {
    imps: {
      policy: async (_input, call) => {
        const slot = await calls.store.readSlot(call.impID);

        return slot?.policy ?? buildGoneRefusal();
      },
      setPolicy: (input, call) => calls.egress.setPolicy(call.impID, call.by, input.policy),
    },
    networks: {
      list: async (_input, call) => {
        const current = await call.readCaller();

        return networks.listNetworks(buildSight(current.caller, current.nowMs));
      },
      create: (input, call) => networks.createNetwork(input.name, call.by),
      remove: async (input, call) => {
        const refused = await networks.removeNetwork(input.name, call.by);

        return refused ?? {};
      },
      join: (input, call) =>
        networks.joinNetwork(call.impID, {
          network: input.network,
          by: call.by,
          canSee: buildSight(call.caller, calls.nowMs()),
        }),
      warnings: (_input, call) =>
        networks.readTrustWarnings(call.impID, buildSight(call.caller, calls.nowMs())),
      leave: (input, call) =>
        networks.leaveNetwork(call.impID, {
          network: input.network,
          by: call.by,
          canSee: buildSight(call.caller, calls.nowMs()),
        }),
    },
  };

  return {
    name: 'network-policy',
    hookCodes: { start: ['POLICY_NOT_IN_FORCE'] },
    procedures,
    beforeImps: calls.egress.start,
  } as const;
}

function buildSight(
  caller: PartCaller,
  nowMs: number,
): Parameters<NetworkService['listNetworks']>[0] {
  return (imp) => caller.access.canSee(imp, nowMs);
}
