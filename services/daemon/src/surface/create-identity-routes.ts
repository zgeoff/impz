import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createIdentityRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    jwks: os.identity.jwks.handler(() => deps.broker.readIdentityDocument()),
    stageKey: os.identity.stageKey.handler(async (context) => {
      await context.context.requireLive();

      return deps.broker.stageIdentityKey(context.input.at);
    }),
  };
}
