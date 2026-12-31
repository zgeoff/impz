import type { Imp, ImpKind } from '@impz/api';
import type { Impd } from '@impz/daemon/host/impd/create-impd';
import { buildSeedClaim } from './build-seed-claim';

type RunCreate = Impd['governed']['creates']['runCreate'];

type CreateImpInput = Awaited<ReturnType<Parameters<RunCreate>[0]['readInput']>>;

// A test names the image, or leaves it to the default, and the stand-in resolves it as the
// imps.create route does.
export type SeedImpInput = Omit<CreateImpInput, 'image'> & {
  readonly image?: string | CreateImpInput['image'] | undefined;
  readonly kind?: ImpKind;
  readonly moveTicketId?: string;

  // false leaves the new imp stopped; left out, it boots
  readonly start?: boolean;
};

export type SeedImps<T extends Pick<Impd['imps'], 'destroyImpId'>> = T & {
  readonly createImp: (input: SeedImpInput) => Promise<Imp>;
  readonly destroyStagedImp: (id: string, ticketId: string | null) => Promise<void>;
};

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
