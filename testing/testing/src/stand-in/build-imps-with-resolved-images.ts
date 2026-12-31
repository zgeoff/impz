import type { Impd } from '@impz/daemon/host/impd/create-impd';
import { buildSeedClaim } from './build-seed-claim';
import type { RunCreate, SeedImps } from './types';

interface SeedImpsDeps {
  readonly images: Pick<Impd['images'], 'resolveImage'>;
  readonly creates: { readonly runCreate: RunCreate };
}

export function buildImpsWithResolvedImages<T extends Pick<Impd['imps'], 'destroyImpId' | 'toApi'>>(
  imps: T,
  deps: SeedImpsDeps,
): SeedImps<T> {
  return {
    ...imps,
    createImp: async (input) => {
      const { kind, moveTicketId, start, ...fields } = input;
      const id = input.id ?? Bun.randomUUIDv7();
      const name = input.name ?? id;

      const staged =
        moveTicketId === undefined
          ? undefined
          : buildSeedClaim(id, name, 'receiving', moveTicketId);

      const claim =
        input.claim ?? (kind === 'builder' ? buildSeedClaim(id, name, 'builder') : staged);

      const imp = await deps.creates.runCreate({
        params: {},
        principal: null,
        ...(start === false && { start: 'stopped' }),
        readInput: async () => ({
          ...fields,
          id,
          image:
            typeof input.image === 'object'
              ? input.image
              : await deps.images.resolveImage(input.image),
          ...(claim !== undefined && { claim }),
        }),
      });

      return imps.toApi(imp);
    },
    destroyStagedImp: async (id, ticketId) => {
      try {
        await imps.destroyImpId(
          id,
          buildSeedClaim(id, id, 'receiving', ticketId ?? undefined).token,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          (error.code === 'CLAIM_ENDED' || error.code === 'CLAIM_CHANGED')
        ) {
          return;
        }

        throw error;
      }
    },
  };
}
