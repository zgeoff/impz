import { toIdentity } from '../platform/principal/to-identity';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createTokenRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    list: os.tokens.list.handler(async (context) => {
      await context.context.requireLive();

      return deps.tokens.readTokens();
    }),
    create: os.tokens.create.handler((context) =>
      deps.tokens.create(
        {
          name: context.input.name,
          ...(context.input.grants !== undefined && { grants: context.input.grants }),
          ...(context.input.scope !== undefined && { scope: context.input.scope }),
          ...(context.input.imps !== undefined && { imps: context.input.imps }),
          sshKeys: context.input.sshKeys ?? [],
          grantable: context.input.grantable ?? [],
          ...(context.input.imageRefPrefix !== undefined && {
            imageRefPrefix: context.input.imageRefPrefix,
          }),
        },
        context.context.principal,
        context.context.requireLive,
      ),
    ),
    update: os.tokens.update.handler(async (context) => {
      const updated = await deps.tokens.update(
        context.input.name,
        {
          ...(context.input.grantable !== undefined && {
            grantable: context.input.grantable,
          }),
          ...(context.input.imageRefPrefix !== undefined && {
            imageRefPrefix: context.input.imageRefPrefix,
          }),
          ...(context.input.generations !== undefined && {
            generations: context.input.generations,
          }),
        },
        context.context.requireLive,
      );

      if (updated.droppedGrants > 0) {
        await deps.broker.applyGrants();
      }

      return updated.token;
    }),
    delete: os.tokens.delete.handler(async (context) => {
      await deps.tokens.remove(context.input.name, context.context.requireLive);

      return {};
    }),
    addKey: os.tokens.addKey.handler((context) =>
      deps.tokens.addKey(context.input.name, context.input.key, context.context.requireLive),
    ),
    removeKey: os.tokens.removeKey.handler(async (context) => {
      await deps.tokens.removeKey(
        context.input.name,
        context.input.fingerprint,
        context.context.requireLive,
      );

      return {};
    }),
    whoami: os.tokens.whoami.handler((context) => ({
      ...toIdentity(context.context.principal),
      grants: context.context.principal.grants,
    })),
  };
}
