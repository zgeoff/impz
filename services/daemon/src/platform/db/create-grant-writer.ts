import { createCheckedGrant, removeCheckedGrant } from './create-checked-grant';
import { createForkGrants } from './create-fork-grants';
import type { ForkAuthority } from './create-fork-grants';
import type { ImpRightsTarget, ImpRightsWriter } from './imp-rights-writer';
import { removeImpGrants } from './remove-imp-grants';

type AddOptions = Omit<Parameters<typeof createCheckedGrant>[1], 'impId'>;

type RemoveOptions = Parameters<typeof removeCheckedGrant>[3];

export type RemoveReceivedGrants = (
  imp: Readonly<ImpRightsTarget>,
  ticket: string,
) => Promise<string[]>;

export function createGrantWriter(write: ImpRightsWriter) {
  return {
    add: (imp: Readonly<ImpRightsTarget>, options: AddOptions, receivingTicket?: string) =>
      write(imp, (trx, id) => createCheckedGrant(trx, { ...options, impId: id }), {
        receivingTicket,
      }),
    remove: (imp: Readonly<ImpRightsTarget>, secret: string, options: RemoveOptions) =>
      write(imp, (trx, id) => removeCheckedGrant(trx, id, secret, options)),
    copyForFork: (
      sourceId: string,
      fork: Readonly<ImpRightsTarget>,
      authority: ForkAuthority | null,
    ) => write(fork, (trx, id) => createForkGrants(trx, sourceId, id, authority)),
    removeReceived: (imp: Readonly<ImpRightsTarget>, receivingTicket: string) =>
      write(imp, (trx, id) => removeImpGrants(trx, id), { receivingTicket }),
  };
}
