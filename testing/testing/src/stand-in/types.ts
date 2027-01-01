import type { Imp } from '@impz/api';
import type { ImpRecord } from '@impz/daemon/host/core/imp-rows';
import type { Impd } from '@impz/daemon/host/impd/create-impd';

export type RunCreate = Impd['governed']['creates']['runCreate'];

type CreateImpInput = Awaited<ReturnType<Parameters<RunCreate>[0]['readInput']>>;

// A test names the image, or leaves it to the default, and the stand-in resolves it as the
// imps.create route does.
export type SeedImpInput = Omit<CreateImpInput, 'image'> & {
  readonly image?: string | CreateImpInput['image'] | undefined;
  readonly kind?: ImpRecord['kind'];

  // false leaves the new imp stopped; left out, it boots
  readonly start?: boolean;
};

export type SeedImps<T> = T & {
  readonly createImp: (input: SeedImpInput) => Promise<Imp>;
};
