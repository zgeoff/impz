import type { ImpKind } from '@impz/api';
import type { Impd } from '@impz/daemon/host/impd/create-impd';
import { buildSeedClaim } from './build-seed-claim';

type CreateImpInput = Parameters<Impd['imps']['createImp']>[0];

// A test names the image, or leaves it to the default, and the stand-in resolves it as the
// imps.create route does.
export type SeedImpInput = Omit<CreateImpInput, 'image'> & {
  readonly image?: string | CreateImpInput['image'] | undefined;
  readonly kind?: ImpKind;
  readonly moveTicketId?: string;
};

export type SeedImps<T extends Pick<Impd['imps'], 'createImp' | 'destroyImpId'>> = Omit<
  T,
  'createImp'
> & {
  readonly createImp: (input: SeedImpInput) => ReturnType<Impd['imps']['createImp']>;
  readonly destroyStagedImp: (id: string, ticketId: string | null) => Promise<void>;
};

export function buildImpsWithResolvedImages<
  T extends Pick<Impd['imps'], 'createImp' | 'destroyImpId'>,
>(imps: T, images: Pick<Impd['images'], 'resolveImage'>): SeedImps<T> {
  return {
    ...imps,
    createImp: async (input) => {
      const { kind, moveTicketId, ...fields } = input;

      const image =
        typeof input.image === 'object' ? input.image : await images.resolveImage(input.image);

      const id = input.id ?? Bun.randomUUIDv7();
      const name = input.name ?? id;

      const staged =
        moveTicketId === undefined
          ? undefined
          : buildSeedClaim(id, name, 'receiving', moveTicketId);

      const claim =
        input.claim ?? (kind === 'builder' ? buildSeedClaim(id, name, 'builder') : staged);

      return imps.createImp({ ...fields, id, image, ...(claim !== undefined && { claim }) });
    },
    destroyStagedImp: async (id, ticketId) => {
      try {
        await imps.destroyImpId(
          id,
          undefined,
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
