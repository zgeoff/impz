import type { PartAccess } from '../../api/types';
import type { HostCheck } from '../../core/write-imp/ask';
import { toIdentity } from '../../platform/caller/to-identity';
import type { Principal } from '../../platform/caller/types';
import type { LiveGuard } from '../../platform/db/types';
import type { TokenStore } from './auth/token-store';
import { makeCredentialCheck } from './make-credential-check';

interface TokenProceduresDeps {
  readonly tokens: TokenStore;
  readonly applyGrants: () => Promise<void>;
  readonly readCredential: PartAccess['readCredential'];
  readonly now: () => number;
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
  const makeAdminCheck = (caller: Caller): HostCheck => {
    const check = makeCredentialCheck({
      principal: caller.principal,
      scope: 'manage',
      readCredential: deps.readCredential,
      now: deps.now,
    });

    return (trx) => check(trx, { on: 'host' });
  };

  return {
    list: async (caller: Caller) => {
      await caller.requireLive();

      return deps.tokens.readTokens();
    },
    create: (input: NewToken, caller: Caller) =>
      deps.tokens.create(
        { ...input, sshKeys: input.sshKeys ?? [], grantable: input.grantable ?? [] },
        caller.principal,
        { by: makeAdminCheck(caller) },
      ),
    update: async (input: TokenChange & NamedToken, caller: Caller) => {
      const { name, ...change } = input;

      const updated = await deps.tokens.update(name, change, { by: makeAdminCheck(caller) });

      if (updated.droppedGrants > 0) {
        await deps.applyGrants();
      }

      return updated.token;
    },
    remove: async (input: NamedToken, caller: Caller) => {
      await deps.tokens.remove(input.name, { by: makeAdminCheck(caller) });

      return {};
    },
    addKey: (input: TokenKey, caller: Caller) =>
      deps.tokens.addKey(input.name, input.key, { by: makeAdminCheck(caller) }),
    removeKey: async (input: TokenFingerprint, caller: Caller) => {
      await deps.tokens.removeKey(input.name, input.fingerprint, { by: makeAdminCheck(caller) });

      return {};
    },
    whoami: (caller: Caller) => ({
      ...toIdentity(caller.principal),
      grants: caller.principal.grants,
    }),
  };
}
