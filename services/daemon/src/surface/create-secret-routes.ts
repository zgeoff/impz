import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createSecretRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    add: os.secrets.add.handler((context) =>
      deps.secrets.addSecret(context.input, context.context.requireLive),
    ),

    list: os.secrets.list.handler(async (context) => {
      const canSee = await deps.access.readImpSight(context.context);
      const secrets = await deps.secrets.listSecrets(canSee);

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
      deps.secrets.refreshSecret(context.input.name, context.context.requireLive),
    ),
    remove: os.secrets.remove.handler(async (context) => {
      await deps.secrets.removeSecret(context.input.name, context.context.requireLive);

      return {};
    }),
  };
}
