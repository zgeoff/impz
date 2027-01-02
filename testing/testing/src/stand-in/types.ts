import type { Imp } from '@impz/api';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { Impd } from '@impz/daemon/host/impd/create-impd';

export type RunCreate = Impd['governed']['creates']['runCreate'];

type CreateImpInput = Exclude<Awaited<ReturnType<Parameters<RunCreate>[0]['readInput']>>, Refused>;

export type ImpCommands = Pick<
  Impd['imps'],
  | 'destroyImp'
  | 'listImps'
  | 'openGuest'
  | 'readImp'
  | 'resizeDisk'
  | 'sleepImp'
  | 'startImp'
  | 'stopImp'
  | 'updateImp'
  | 'wakeImp'
>;

// the same commands, which throw where impd refuses
export type ThrowingCommands = {
  readonly [Name in keyof ImpCommands]: (
    ...args: Parameters<ImpCommands[Name]>
  ) => Promise<Exclude<Awaited<ReturnType<ImpCommands[Name]>>, Refused>>;
};

// A test names the image, or leaves it to the default, and the stand-in resolves it as the
// imps.create route does.
export type SeedImpInput = Omit<CreateImpInput, 'image'> & {
  readonly image?: string | CreateImpInput['image'] | undefined;
  readonly kind?: Parameters<RunCreate>[0]['params']['kind'];

  // false leaves the new imp stopped; left out, it boots
  readonly start?: boolean;
};

export type SeedImps<T> = T & {
  readonly createImp: (input: SeedImpInput) => Promise<Imp>;
};
