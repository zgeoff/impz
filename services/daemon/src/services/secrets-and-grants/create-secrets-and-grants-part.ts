import type { Handlers } from '../../api/types';
import type { Refused } from '../../core/tables/refused';
import { ImpdError } from '../../platform/errors/impd-error';
import type { SecretsAndGrantsCalls } from './types';

export function createSecretsAndGrantsPart(service: SecretsAndGrantsCalls) {
  const procedures: Handlers<'secrets-and-grants'> = {
    secrets: {
      add: (input, call) => service.addSecret(input, call.by),
      list: async (_input, call) => {
        const current = await call.readCaller();

        const listed = await service.listSecrets(
          (imp) => current.caller.access.decideImp(imp, 'read', current.nowMs) === null,
        );

        return [...listed];
      },
      refresh: (input, call) => service.refreshSecret(input.name, call.by),
      remove: async (input, call) => {
        await service.removeSecret(input.name, call.by);

        return {};
      },
    },
    grants: {
      add: async (input, call) => {
        const refused = await service.addGrant({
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
        const refused = await service.removeGrant({
          impID: call.impID,
          secret: input.secret,
          by: call.byGrant,
        });

        return toGrantAnswer(refused);
      },
      listNames: async (_input, call) => [...(await service.listGrantNames(call.impID))],
      list: async (_input, call) => [...(await service.listGrants(call.impID))],
    },
  };

  return {
    name: 'secrets-and-grants',
    procedures,
    loops: [{ name: 'grants', everyMs: 60_000, run: service.applyGrants }],
  } as const;
}

// Every call may answer BAD_REQUEST, so no procedure declares it and a handler throws it.
function toGrantAnswer(refused: Refused | null): Record<string, never> | Refused {
  if (refused?.code === 'BAD_REQUEST') {
    throw new ImpdError('BAD_REQUEST', { message: refused.message });
  }

  return refused ?? {};
}
