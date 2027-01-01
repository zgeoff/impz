import { toExactOptional } from '@zgeoff/std';
import type { Handlers } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { readCallAudit } from './audit/read-call-audit';
import type { TokenStore } from './auth/token-store';
import { toIdentity } from './principal/to-identity';

type AccessDeps = Parameters<typeof readCallAudit>[0] & {
  readonly tokens: TokenStore;
  readonly applyGrants: () => Promise<void>;

  // Every call may answer BAD_REQUEST, so no procedure declares it and a handler throws it.
  readonly buildBadRequest: (message: string) => Error;
};

export function createAccessProcedures(deps: AccessDeps) {
  const toAnswer = <T>(answer: T | Refused): T | Refused => {
    if (isRefused(answer) && answer.code === 'BAD_REQUEST') {
      throw deps.buildBadRequest(answer.message);
    }

    return answer;
  };

  const procedures: Handlers<'access'> = {
    tokens: {
      list: async (_input, call) => {
        await call.readCaller();

        return deps.tokens.readTokens();
      },
      create: async (input, call) => {
        const created = await deps.tokens.create(
          {
            ...toExactOptional(input),
            sshKeys: input.sshKeys ?? [],
            grantable: input.grantable ?? [],
          },
          call.caller.principal,
          call.by,
        );

        return toAnswer(created);
      },
      update: async (input, call) => {
        const { name, ...change } = toExactOptional(input);

        const written = await deps.tokens.update(name, change, call.by);

        const updated = toAnswer(written);

        if (isRefused(updated)) {
          return updated;
        }

        if (updated.droppedGrants > 0) {
          await deps.applyGrants();
        }

        return updated.token;
      },
      remove: async (input, call) => {
        const refused = await deps.tokens.remove(input.name, call.by);

        return refused ?? {};
      },
      addKey: async (input, call) => {
        const added = await deps.tokens.addKey(input.name, input.key, call.by);

        return toAnswer(added);
      },
      removeKey: async (input, call) => {
        const refused = await deps.tokens.removeKey(input.name, input.fingerprint, call.by);

        return refused ?? {};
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
