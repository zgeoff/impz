import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readImpSight } from './read-imp-sight';

export function createSecretRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    add: os.secrets.add.handler((context) =>
      deps.broker.addSecret(context.input, context.context.requireLive),
    ),

    list: os.secrets.list.handler(async (context) => {
      const canSee = await readImpSight(
        deps.imps,
        context.context.principal,
        context.context.nowMs,
      );

      const secrets = await deps.broker.listSecrets(canSee);

      return secrets.map((secret) => ({
        name: secret.name,
        kind: secret.kind,
        rules: secret.rules,
        env: secret.env,
        imps: secret.imps,
        createdAt: secret.createdAt,
        generation: secret.generation,
        oauth: secret.oauth,
        githubApp: secret.githubApp,
      }));
    }),
    refresh: os.secrets.refresh.handler((context) =>
      deps.broker.refreshSecret(context.input.name, context.context.requireLive),
    ),
    delete: os.secrets.delete.handler(async (context) => {
      await deps.broker.deleteSecret(context.input.name, context.context.requireLive);

      return {};
    }),
  };
}
