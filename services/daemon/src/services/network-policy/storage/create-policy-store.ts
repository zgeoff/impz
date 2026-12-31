import type { EgressPolicy } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import type { ImpID, Trx } from '../../../core/tables/types';
import { policyCopyPart } from '../policy-copy-part';
import type { EgressSlot, NetworkGuest, PolicyGuest, PolicyGuests, PolicyStore } from '../types';
import type { PolicyTables } from './open-policy-tables';
import { parseStoredPolicy } from './parse-stored-policy';

export function createPolicyStore(storage: PolicyTables, guests: PolicyGuests): PolicyStore {
  const tables = storage.tables;

  const readPolicy = async (impID: string, trx?: Trx): Promise<EgressPolicy> => {
    const [row] = await tables
      .select(trx)
      .from('egress_policies')
      .where('impID', '=', toTagged<ImpID>(impID))
      .list();

    return parseStoredPolicy(row);
  };

  const listNetworkGuests = async (): Promise<NetworkGuest[]> => {
    const listed = await guests.listGuests();
    const members = await tables.select().from('network_members').list();

    // after the members: a network that goes in between takes them with it
    const networks = await tables.select().from('networks').list();

    const guestByID = new Map(listed.map((guest) => [guest.id, guest]));
    const nameByID = new Map(networks.map((network) => [network.id, network.name]));

    return members
      .flatMap((member) => {
        const guest = guestByID.get(member.impID);
        const network = nameByID.get(member.network_id);

        return guest === undefined || network === undefined ? [] : [{ network, guest }];
      })
      .toSorted(
        (first, second) =>
          compareText(first.network, second.network) ||
          compareText(first.guest.name, second.guest.name) ||
          compareText(first.guest.id, second.guest.id),
      );
  };

  const readNetworks = async (impID: string, trx?: Trx): Promise<string[]> => {
    const members = await tables
      .select(trx)
      .from('network_members')
      .where('impID', '=', toTagged<ImpID>(impID))
      .list();

    const ids = members.map((member) => member.network_id);

    const networks = await tables
      .select(trx)
      .from('networks')
      .whereIn('id', ids)
      .orderBy('name', 'asc')
      .list();

    return networks.map((network) => network.name);
  };

  return {
    readPolicy,
    readNetworks,
    readCopied: async (path, impID, trx) => {
      const policy = await readPolicy(impID, trx);

      const networks = path === 'kept' ? await readNetworks(impID, trx) : [];

      return policyCopyPart.pick(path, { ...policy, networks }).value;
    },
    readNetworkByName: async (name, trx) => {
      const [network] = await tables.select(trx).from('networks').where('name', '=', name).list();

      return network;
    },
    listNetworks: () => tables.select().from('networks').orderBy('name', 'asc').list(),
    listNetworkGuests,
    listMembers: async () => {
      const members = await listNetworkGuests();

      return members.map((member) => ({
        network: member.network,
        impId: member.guest.id,
        name: member.guest.name,
        project: member.guest.project,
        slot: member.guest.slot,
        guestIp: member.guest.guestIp,
      }));
    },
    listSlots: async () => {
      const listed = await guests.listGuests();
      const rows = await tables.select().from('egress_policies').list();

      const byID = new Map<string, (typeof rows)[number]>(rows.map((row) => [row.impID, row]));

      return listed
        .toSorted((first, second) => first.slot - second.slot)
        .map((guest) => toEgressSlot(guest, parseStoredPolicy(byID.get(guest.id))));
    },
    readSlot: async (impID) => {
      const policy = await readPolicy(impID);

      // after the policy: an imp that goes in between takes its policy with it
      const guest = await guests.readGuest(impID);

      return guest === undefined ? undefined : toEgressSlot(guest, policy);
    },
  };
}

function compareText(first: string, second: string): number {
  if (first === second) {
    return 0;
  }

  return first < second ? -1 : 1;
}

function toEgressSlot(guest: PolicyGuest, policy: EgressPolicy): EgressSlot {
  return {
    impId: guest.id,
    name: guest.name,
    slot: guest.slot,
    guestIp: guest.guestIp,
    policy,
    isBuilder: guest.isBuilder,
  };
}
