import { toExactOptional } from '@zgeoff/std';
import type { Handlers } from '../../api/types';
import { toIdentity } from '../../platform/caller/to-identity';
import { readCallAudit } from './audit/read-call-audit';
import type { TokenStore } from './auth/token-store';

type AccessDeps = Parameters<typeof readCallAudit>[0] & {
  readonly tokens: TokenStore;
  readonly applyGrants: () => Promise<void>;
};

export function createAccessProcedures(deps: AccessDeps) {
  const procedures: Handlers<'access'> = {
    tokens: {
      list: async (_input, call) => {
        await call.readCaller();

        return deps.tokens.readTokens();
      },
      create: (input, call) =>
        deps.tokens.create(
          {
            ...toExactOptional(input),
            sshKeys: input.sshKeys ?? [],
            grantable: input.grantable ?? [],
          },
          call.caller.principal,
          { by: call.by },
        ),
      update: async (input, call) => {
        const { name, ...change } = toExactOptional(input);

        const updated = await deps.tokens.update(name, change, { by: call.by });

        if (updated.droppedGrants > 0) {
          await deps.applyGrants();
        }

        return updated.token;
      },
      remove: async (input, call) => {
        await deps.tokens.remove(input.name, { by: call.by });

        return {};
      },
      addKey: (input, call) => deps.tokens.addKey(input.name, input.key, { by: call.by }),
      removeKey: async (input, call) => {
        await deps.tokens.removeKey(input.name, input.fingerprint, { by: call.by });

        return {};
      },
      whoami: (_input, call) =>
        Promise.resolve({
          ...toIdentity(call.caller.principal),
          grants: call.caller.principal.grants,
        }),
    },
    audit: {
      calls: async (input, call) => {
        const current = await call.readCaller();

        return readCallAudit(
          deps,
          { principal: current.caller.principal, nowMs: current.nowMs },
          input,
        );
      },
    },
  };

  return { name: 'access', procedures } as const;
}
