import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readImpSight } from './read-imp-sight';

export function createNetworkRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    list: os.networks.list.handler(async (context) => {
      const networks = await deps.networks.listNetworks();
      const canSee = await readImpSight(deps.imps, context.context.principal, deps.now());

      return networks.map((network) => ({
        name: network.name,
        imps: network.imps.filter(canSee),
        createdAt: network.createdAt,
      }));
    }),
    create: os.networks.create.handler((context) =>
      deps.networks.createNetwork(context.input.name),
    ),
    delete: os.networks.delete.handler(async (context) => {
      await deps.networks.removeNetwork(context.input.name);

      return {};
    }),
    join: os.networks.join.handler(async (context) => {
      const canSee = await readImpSight(deps.imps, context.context.principal, deps.now());

      return deps.networks.joinNetwork(context.input.network, context.input.name, canSee);
    }),
    leave: os.networks.leave.handler(async (context) => {
      const canSee = await readImpSight(deps.imps, context.context.principal, deps.now());

      return deps.networks.leaveNetwork(context.input.network, context.input.name, canSee);
    }),
    warnings: os.networks.warnings.handler(async (context) => {
      const canSee = await readImpSight(deps.imps, context.context.principal, deps.now());

      return deps.networks.readTrustWarnings(context.input.name, canSee);
    }),
  };
}
