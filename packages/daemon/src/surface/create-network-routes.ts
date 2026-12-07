import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readImpSight } from './read-imp-sight';
import { requireResolvedTarget, requireWriteTarget } from './require-resolved-imp';

export function createNetworkRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    list: os.networks.list.handler(async (context) => {
      const canSee = await readImpSight(
        deps.imps,
        context.context.principal,
        context.context.nowMs,
      );

      return deps.networks.listNetworks(canSee);
    }),
    create: os.networks.create.handler((context) =>
      deps.networks.createNetwork(context.input.name, context.context.requireLive),
    ),
    delete: os.networks.delete.handler(async (context) => {
      await deps.networks.removeNetwork(context.input.name, context.context.requireLive);

      return {};
    }),
    join: os.networks.join.handler(async (context) => {
      const canSee = await readImpSight(
        deps.imps,
        context.context.principal,
        context.context.nowMs,
      );

      return deps.networks.joinNetwork(
        context.input.network,
        requireWriteTarget(context.context, 'name', context.input.name),
        canSee,
      );
    }),
    leave: os.networks.leave.handler(async (context) => {
      const canSee = await readImpSight(
        deps.imps,
        context.context.principal,
        context.context.nowMs,
      );

      return deps.networks.leaveNetwork(
        context.input.network,
        requireWriteTarget(context.context, 'name', context.input.name),
        canSee,
      );
    }),
    warnings: os.networks.warnings.handler(async (context) => {
      const canSee = await readImpSight(
        deps.imps,
        context.context.principal,
        context.context.nowMs,
      );

      return deps.networks.readTrustWarnings(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
        canSee,
      );
    }),
  };
}
