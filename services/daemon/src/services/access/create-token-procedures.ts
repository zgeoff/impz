import { toIdentity } from '../../platform/caller/to-identity';
import type { Principal } from '../../platform/caller/types';
import type { LiveGuard } from '../../platform/db/types';
import type { TokenStore } from './auth/token-store';

interface TokenProceduresDeps {
  readonly tokens: TokenStore;
  readonly applyGrants: () => Promise<void>;
}

interface Caller {
  readonly principal: Principal;
  readonly requireLive: LiveGuard;
}

type NewToken = Parameters<TokenStore['create']>[0];

type TokenChange = Parameters<TokenStore['update']>[1];

interface NamedToken {
  readonly name: string;
}

interface TokenKey extends NamedToken {
  readonly key: string;
}

interface TokenFingerprint extends NamedToken {
  readonly fingerprint: string;
}

export function createTokenProcedures(deps: TokenProceduresDeps) {
  return {
    list: async (caller: Caller) => {
      await caller.requireLive();

      return deps.tokens.readTokens();
    },
    create: (input: NewToken, caller: Caller) =>
      deps.tokens.create(
        { ...input, sshKeys: input.sshKeys ?? [], grantable: input.grantable ?? [] },
        caller.principal,
        caller.requireLive,
      ),
    update: async (input: TokenChange & NamedToken, caller: Caller) => {
      const { name, ...change } = input;

      const updated = await deps.tokens.update(name, change, caller.requireLive);

      if (updated.droppedGrants > 0) {
        await deps.applyGrants();
      }

      return updated.token;
    },
    remove: async (input: NamedToken, caller: Caller) => {
      await deps.tokens.remove(input.name, caller.requireLive);

      return {};
    },
    addKey: (input: TokenKey, caller: Caller) =>
      deps.tokens.addKey(input.name, input.key, caller.requireLive),
    removeKey: async (input: TokenFingerprint, caller: Caller) => {
      await deps.tokens.removeKey(input.name, input.fingerprint, caller.requireLive);

      return {};
    },
    whoami: (caller: Caller) => ({
      ...toIdentity(caller.principal),
      grants: caller.principal.grants,
    }),
  };
}
