import type { Handlers } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import { ImpdError } from '../../platform/errors/impd-error';
import type { Grants } from './grants/types';

export function createSecretsAndGrantsPart(grants: Grants) {
  const procedures: Handlers<'secrets-and-grants'> = {
    grants: {
      add: async (input, call) => {
        const refused = await grants.addGrant({
          impID: call.impID,
          secret: input.secret,
          filter: input.filter,
          scope: input.scope,
          generation: input.generation,
          by: call.byGrant,
        });

        return toGrantAnswer(refused);
      },
      remove: async (input, call) => {
        const refused = await grants.removeGrant({
          impID: call.impID,
          secret: input.secret,
          by: call.byGrant,
        });

        return toGrantAnswer(refused);
      },
      listNames: async (_input, call) => [...(await grants.listGrantNames(call.impID))],
      list: async (_input, call) => [...(await grants.listGrants(call.impID))],
    },
  };

  return {
    name: 'secrets-and-grants',
    procedures,
    loops: [{ name: 'grants', everyMs: 60_000, run: grants.applyGrants }],
  } as const;
}

// Every call may answer BAD_REQUEST, so no procedure declares it and a handler throws it.
function toGrantAnswer(refused: Refused | null): Record<string, never> | Refused {
  if (refused?.code === 'BAD_REQUEST') {
    throw new ImpdError('BAD_REQUEST', { message: refused.message });
  }

  return refused ?? {};
}
