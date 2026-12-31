import type { Imp, ImpKind } from '@impz/api';
import type { Impd } from '@impz/daemon/host/impd/create-impd';

export type RunCreate = Impd['governed']['creates']['runCreate'];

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
