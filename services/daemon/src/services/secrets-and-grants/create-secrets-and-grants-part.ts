import type { Handlers } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { SecretsAndGrantsCalls } from './types';

// Every call may answer BAD_REQUEST, so no procedure declares it and a handler throws it.
type BuildBadRequest = (message: string) => Error;

export function createSecretsAndGrantsPart(
  service: SecretsAndGrantsCalls,
  buildBadRequest: BuildBadRequest,
) {
  const toAnswer = <T>(answer: T | Refused): T | Refused => {
    if (isRefused(answer) && answer.code === 'BAD_REQUEST') {
      throw buildBadRequest(answer.message);
    }

    return answer;
  };

  const procedures: Handlers<'secrets-and-grants'> = {
    secrets: {
      add: async (input, call) => {
        const added = await service.addSecret(input, call.by);

        return toAnswer(added);
      },
      list: async (_input, call) => {
        const current = await call.readCaller();

        const listed = await service.listSecrets(
          (imp) => current.caller.access.decideImp(imp, 'read', current.nowMs) === null,
        );

        return [...listed];
      },
      refresh: async (input, call) => {
        const refreshed = await service.refreshSecret(input.name, call.by);

        return toAnswer(refreshed);
      },
      remove: async (input, call) => {
        const refused = await service.removeSecret(input.name, call.by);

        return toAnswer(refused ?? {});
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

        return toAnswer(refused ?? {});
      },
      remove: async (input, call) => {
        const refused = await service.removeGrant({
          impID: call.impID,
          secret: input.secret,
          by: call.byGrant,
        });

        return toAnswer(refused ?? {});
      },
      listNames: async (_input, call) => [...(await service.listGrantNames(call.impID))],
      list: async (_input, call) => [...(await service.listGrants(call.impID))],
    },
  };

  return {
    name: 'secrets-and-grants',
    procedures,
    beforeImps: service.recoverFiles,
    loops: [{ name: 'grants', everyMs: 60_000, run: service.applyGrants }],
  } as const;
}
