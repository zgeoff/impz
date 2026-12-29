import { findGrantAuthority } from '../services/access/principal/find-grant-authority';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireResolvedTarget } from './require-resolved-imp';

export function createGrantRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    add: os.grants.add.handler(async (context) => {
      const input = context.input;

      await deps.broker.addGrant(
        {
          ...requireResolvedTarget(context.context.imps, 'name', input.name),
          caller: context.context.principal,
        },
        input.secret,
        findGrantAuthority(context.context.principal, input.secret),
        {
          filter: input.filter,
          generation: input.generation,
          scope: input.scope,
        },
      );

      return {};
    }),
    remove: os.grants.remove.handler(async (context) => {
      const input = context.input;

      await deps.broker.removeGrant(
        {
          ...requireResolvedTarget(context.context.imps, 'name', input.name),
          caller: context.context.principal,
        },
        input.secret,
        findGrantAuthority(context.context.principal, input.secret),
      );

      return {};
    }),
    listNames: os.grants.listNames.handler((context) =>
      deps.broker.listGrants(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
      ),
    ),
    list: os.grants.list.handler((context) =>
      deps.broker.listGrantDetails(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
      ),
    ),
  };
}
