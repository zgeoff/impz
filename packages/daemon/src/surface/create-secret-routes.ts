import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readImpSight } from './read-imp-sight';

export function createSecretRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    add: os.secrets.add.handler((context) => deps.broker.addSecret(context.input)),

    list: os.secrets.list.handler(async (context) => {
      const secrets = await deps.broker.listSecrets();
      const canSee = await readImpSight(deps.imps, context.context.principal, deps.now());

      return secrets.map((secret) => ({
        name: secret.name,
        kind: secret.kind,
        rules: secret.rules,
        env: secret.env,
        imps: secret.imps.filter(canSee),
        createdAt: secret.createdAt,
        generation: secret.generation,
        oauth: secret.oauth,
      }));
    }),
    refresh: os.secrets.refresh.handler((context) => deps.broker.refreshSecret(context.input.name)),
    delete: os.secrets.delete.handler(async (context) => {
      await deps.broker.deleteSecret(context.input.name);

      return {};
    }),
  };
}
