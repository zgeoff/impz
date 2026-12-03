import type { Token } from '@impz/api';
import type { StoredToken } from '../identity/auth/token-store';
import { toIdentity } from '../platform/principal/caller';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createTokenRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    list: os.tokens.list.handler(() =>
      Promise.all(deps.tokens.list().map((token) => readToken(deps, token))),
    ),
    create: os.tokens.create.handler(async (context) => {
      const created = await deps.tokens.create({
        name: context.input.name,
        scope: context.input.scope,
        imps: context.input.imps ?? null,
        sshKeys: context.input.sshKeys ?? [],
        grantable: context.input.grantable ?? [],
        ...(context.input.imageRefPrefix !== undefined && {
          imageRefPrefix: context.input.imageRefPrefix,
        }),
      });

      return { token: await readToken(deps, created.token), secret: created.secret };
    }),
    update: os.tokens.update.handler(async (context) => {
      const updated = await deps.tokens.update(context.input.name, {
        ...(context.input.grantable !== undefined && { grantable: context.input.grantable }),
        ...(context.input.imageRefPrefix !== undefined && {
          imageRefPrefix: context.input.imageRefPrefix,
        }),
        ...(context.input.generations !== undefined && { generations: context.input.generations }),
      });

      if (updated.droppedGrants > 0) {
        await deps.broker.applyGrants();
      }

      return readToken(deps, updated.token);
    }),
    delete: os.tokens.delete.handler(async (context) => {
      await deps.tokens.remove(context.input.name);

      return {};
    }),
    addKey: os.tokens.addKey.handler((context) =>
      deps.tokens.addKey(context.input.name, context.input.key),
    ),
    removeKey: os.tokens.removeKey.handler(async (context) => {
      await deps.tokens.removeKey(context.input.name, context.input.fingerprint);

      return {};
    }),
    whoami: os.tokens.whoami.handler((context) => toIdentity(context.context.caller)),
  };
}

async function readToken(deps: RouterDeps, token: Readonly<StoredToken>): Promise<Token> {
  return { ...token, staleGrantable: await deps.tokens.readStaleGrantable(token.name) };
}
