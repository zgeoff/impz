import { toRefusalError } from '@impz/daemon/host/api/to-refusal-error';
import { isRefused } from '@impz/daemon/host/core/refused';
import type { Impd } from '@impz/daemon/host/impd/create-impd';
import { buildSeedClaim } from './build-seed-claim';
import type { RunCreate, SeedImps } from './types';

interface SeedImpsDeps {
  readonly images: Pick<Impd['images'], 'resolveImage'>;
  readonly creates: { readonly runCreate: RunCreate };
}

export function buildImpsWithResolvedImages<T extends Pick<Impd['views'], 'toApi'>>(
  imps: T,
  deps: SeedImpsDeps,
): SeedImps<T> {
  return {
    ...imps,
    createImp: async (input) => {
      const { kind, start, ...fields } = input;
      const id = input.id ?? Bun.randomUUIDv7();
      const name = input.name ?? id;

      const claim =
        input.claim ?? (kind === 'builder' ? buildSeedClaim(id, name, 'builder') : undefined);

      const imp = await deps.creates.runCreate({
        params: {},
        principal: null,
        ...(start === false && { start: 'stopped' }),
        readInput: async () => {
          const image =
            typeof input.image === 'object'
              ? input.image
              : await deps.images.resolveImage(input.image);

          return isRefused(image)
            ? image
            : { ...fields, id, image, ...(claim !== undefined && { claim }) };
        },
      });

      if (isRefused(imp)) {
        throw toRefusalError(imp);
      }

      return imps.toApi(imp);
    },
  };
}
