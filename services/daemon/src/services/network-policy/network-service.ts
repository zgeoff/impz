import { EGRESS_MODE_TRAITS, formatImpRef } from '@impz/api';
import type { EgressMode, ImpAttributes, Network, NetworkJoin } from '@impz/api';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID, Trx } from '../../core/tables/types';
import type { Check, HostCheck } from '../../core/write-imp/ask';
import type { WritableImp } from '../../core/write-imp/imp';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildGoneRefusal } from './build-gone-refusal';
import { buildNoNetworkRefusal } from './build-no-network-refusal';
import { collectPartedPairs } from './collect-parted-pairs';
import type { EgressService } from './egress-service';
import type { OwedFlushes } from './storage/create-owed-flushes';
import type { PolicyTables } from './storage/open-policy-tables';
import type {
  NetworkRow,
  OwedFlush,
  PolicyGuest,
  PolicyGuests,
  PolicyImps,
  PolicyStore,
} from './types';

export interface NetworkDeps {
  readonly storage: PolicyTables;
  readonly store: PolicyStore;
  readonly guests: Pick<PolicyGuests, 'readGuest'>;
  readonly imps: PolicyImps;
  readonly owed: OwedFlushes;
  readonly egress: Pick<EgressService, 'changeNetworks'>;
}

type CanSeeImp = (imp: ImpAttributes & { readonly isHidden: boolean }) => boolean;

interface MemberChange {
  readonly network: string;
  readonly by: Check;

  // says which imps the caller may see; the answer names no other imp
  readonly canSee: CanSeeImp;
}

export interface NetworkService {
  readonly listNetworks: (canSee: CanSeeImp) => Promise<Network[]>;
  readonly createNetwork: (name: string, by: HostCheck) => Promise<Network | Refused>;
  readonly removeNetwork: (name: string, by: HostCheck) => Promise<Refused | null>;
  readonly joinNetwork: (id: ImpID, change: MemberChange) => Promise<NetworkJoin | Refused>;
  readonly leaveNetwork: (id: ImpID, change: MemberChange) => Promise<Network | Refused>;
  readonly readTrustWarnings: (id: ImpID, canSee: CanSeeImp) => Promise<string[] | Refused>;

  // throws NOT_FOUND for a name that no network has, before a create makes anything
  readonly requireNetworks: (names: readonly string[]) => Promise<void>;
}

const TRUSTS_OPEN = 'a public, box or none imp trusts its open peers';
const TRUSTS_PUBLIC = 'a box or none imp trusts its public peers';

export function createNetworkService(deps: NetworkDeps): NetworkService {
  const store = deps.store;
  const tables = deps.storage.tables;
  const transact = deps.storage.transact;

  const readMembers = async (networkName: string): Promise<PolicyGuest[]> => {
    const members = await store.listNetworkGuests();

    return members.filter((member) => member.network === networkName).map((member) => member.guest);
  };

  const readNetwork = async (name: string, canSee: CanSeeImp): Promise<Network | Refused> => {
    const network = await store.readNetworkByName(name);
    const members = await readMembers(name);

    return network === undefined
      ? buildNoNetworkRefusal(name)
      : toAPINetwork(
          network,
          members.filter((member) => canSee(member)),
        );
  };

  const readTrustWarning = async (
    networkName: string,
    imp: PolicyGuest,
    canSee: CanSeeImp,
  ): Promise<string | null> => {
    // a rename or a project change can take the imp out of the caller's sight during the call
    if (!canSee(imp)) {
      return null;
    }

    const impName = formatImpRef(imp);

    const slots = await store.listSlots();

    const modes = new Map(slots.map((slot) => [slot.impId, slot.policy.mode]));

    const members = await readMembers(networkName);

    const others = members.filter((member) => member.id !== imp.id);
    const mode = modes.get(imp.id);
    const open = others.filter((member) => isOpen(modes.get(member.id)));
    const closed = others.filter((member) => !isOpen(modes.get(member.id)));
    const publics = others.filter((member) => isPublic(modes.get(member.id)));
    const boxed = others.filter((member) => isBoxOrNone(modes.get(member.id)));

    if (!isOpen(mode) && open.length > 0) {
      return `${impName} is ${String(mode)}, but ${nameImps(open, canSee)} on ${networkName} ${open.length === 1 ? 'is' : 'are'} open and can relay for it: ${TRUSTS_OPEN}`;
    }

    if (isOpen(mode) && closed.length > 0) {
      return `${impName} is open, so ${nameImps(closed, canSee)} on ${networkName} can reach anything through it: ${TRUSTS_OPEN}`;
    }

    if (isBoxOrNone(mode) && publics.length > 0) {
      return `${impName} is ${String(mode)}, but ${nameImps(publics, canSee)} on ${networkName} ${publics.length === 1 ? 'is' : 'are'} public and can relay for it to the internet: ${TRUSTS_PUBLIC}`;
    }

    if (isPublic(mode) && boxed.length > 0) {
      return `${impName} is public, so ${nameImps(boxed, canSee)} on ${networkName} can reach the internet through it: ${TRUSTS_PUBLIC}`;
    }

    return null;
  };

  const addMember = (trx: Trx, imp: WritableImp, networkID: string): Promise<void> =>
    tables.putFor(trx, imp, 'network_members', { network_id: networkID });

  // for a change that the firewall refused: a claim that landed since then refuses this too
  const restoreMember = async (trx: Trx, id: ImpID, networkID: string): Promise<Refused | null> => {
    const imp = await deps.imps.writeImp(trx, { id, by: 'impd' }, {});

    if (isRefused(imp)) {
      return imp;
    }

    await addMember(trx, imp, networkID);

    return null;
  };

  const readMembership = async (trx: Trx, id: ImpID, networkID: string): Promise<boolean> => {
    const rows = await tables
      .select(trx)
      .from('network_members')
      .where('impID', '=', id)
      .where('network_id', '=', networkID)
      .list();

    return rows.length > 0;
  };

  // takes the imps off the network, and stores the connections that this has to end
  const partMembers = async (
    trx: Trx,
    networkID: string,
    impIDs: readonly ImpID[],
  ): Promise<readonly OwedFlush[]> => {
    const members = await tables
      .select(trx)
      .from('network_members')
      .where('network_id', '=', networkID)
      .list();

    const memberships = await tables
      .select(trx)
      .from('network_members')
      .whereIn(
        'impID',
        members.map((member) => member.impID),
      )
      .list();

    const pairs = collectPartedPairs(memberships, { networkID, impIDs });

    const owed = await deps.owed.addForPairs(trx, pairs);

    for (const impID of impIDs) {
      await tables.revokeFor(trx, impID, 'network_members', { network_id: networkID });
    }

    return owed;
  };

  // Null when every imp that is still here is back on the network. The caller may not see the others,
  // so the answer counts them, and the log names them.
  const describeAbsent = async (
    networkName: string,
    refusals: ReadonlyMap<ImpID, Refused>,
  ): Promise<string | null> => {
    const absent: string[] = [];

    for (const [impID, refused] of refusals) {
      const imp = await deps.guests.readGuest(impID);

      if (imp !== undefined) {
        absent.push(formatImpRef(imp));

        getImpdLogger('egress').warning('{imp} stays off {network}: {error}', {
          imp: formatImpRef(imp),
          network: networkName,
          error: refused.message,
        });
      }
    }

    if (absent.length === 0) {
      return null;
    }

    return absent.length === 1
      ? `1 imp stays off ${networkName}`
      : `${String(absent.length)} imps stay off ${networkName}`;
  };

  return {
    listNetworks: async (canSee) => {
      const networks = await store.listNetworks();
      const members = await store.listNetworkGuests();

      return networks.map((network) =>
        toAPINetwork(
          network,
          members
            .filter((member) => member.network === network.name && canSee(member.guest))
            .map((member) => member.guest),
        ),
      );
    },

    createNetwork: async (name, by) => {
      const created = await deps.egress.changeNetworks<NetworkRow>({
        write: () =>
          transact(async (trx, atMs) => {
            const denied = await by(trx);

            if (denied !== null) {
              return denied;
            }

            const taken = await store.readNetworkByName(name, trx);

            if (taken !== undefined) {
              return buildRefused('CONFLICT', `network ${name} already exists`, {
                kind: 'network',
                name,
              });
            }

            const network = { id: Bun.randomUUIDv7(), name, created_at: atMs };

            await tables.insert(trx, 'networks', network);

            return network;
          }),
        undo: (network) =>
          transact(async (trx) => {
            const joined = await tables
              .select(trx)
              .from('network_members')
              .where('network_id', '=', network.id)
              .list();

            // a create put its imp on the network since the write, and was told so
            if (joined.length > 0) {
              return `network ${name} stays, because an imp is on it`;
            }

            await tables.remove(trx, 'networks', { id: network.id });

            return null;
          }),
      });

      return isRefused(created) ? created : toAPINetwork(created, []);
    },

    removeNetwork: async (name, by) => {
      const removed = await deps.egress.changeNetworks({
        write: () =>
          transact(async (trx) => {
            const denied = await by(trx);

            if (denied !== null) {
              return denied;
            }

            const network = await store.readNetworkByName(name, trx);

            if (network === undefined) {
              return buildNoNetworkRefusal(name);
            }

            const members = await tables
              .select(trx)
              .from('network_members')
              .where('network_id', '=', network.id)
              .list();

            const impIDs = members.map((member) => member.impID);

            const owed = await partMembers(trx, network.id, impIDs);

            await tables.remove(trx, 'networks', { id: network.id });

            return { network, impIDs, owed };
          }),
        undo: async (written) => {
          const off = await transact(async (trx) => {
            await tables.insert(trx, 'networks', written.network);

            // an imp that moves or is gone keeps none of the others off the network
            const refusals = new Map<ImpID, Refused>();

            for (const impID of written.impIDs) {
              const refused = await restoreMember(trx, impID, written.network.id);

              if (refused !== null) {
                refusals.set(impID, refused);
              }
            }

            await deps.owed.removeOwed(
              trx,
              written.owed.filter((flush) => !flush.impIDs.some((impID) => refusals.has(impID))),
            );

            return refusals;
          });

          return isRefused(off) ? off : describeAbsent(name, off);
        },
      });

      return isRefused(removed) ? removed : null;
    },

    joinNetwork: async (id, change) => {
      const written = await deps.egress.changeNetworks({
        write: () =>
          transact(async (trx) => {
            const imp = await deps.imps.writeImp(trx, { id, by: change.by }, {});

            if (isRefused(imp)) {
              return imp;
            }

            const network = await store.readNetworkByName(change.network, trx);

            if (network === undefined) {
              return buildNoNetworkRefusal(change.network);
            }

            const isMember = await readMembership(trx, id, network.id);

            if (!isMember) {
              await addMember(trx, imp, network.id);
            }

            return { networkID: network.id, isChanged: !isMember };
          }),
        undo: (added) =>
          transact(async (trx) => {
            if (added.isChanged) {
              await tables.revokeFor(trx, id, 'network_members', { network_id: added.networkID });
            }

            return null;
          }),
      });

      if (isRefused(written)) {
        return written;
      }

      const imp = await deps.guests.readGuest(id);

      if (imp === undefined) {
        return buildGoneRefusal();
      }

      const joined = await readNetwork(change.network, change.canSee);

      if (isRefused(joined)) {
        return joined;
      }

      const warning = await readTrustWarning(change.network, imp, change.canSee);

      return { ...joined, warning };
    },

    // An imp that is claimed, such as one that moves, may still leave, so this reads the imp and
    // asks for no proof that it may be written.
    leaveNetwork: async (id, change) => {
      const written = await deps.egress.changeNetworks({
        write: () =>
          transact(async (trx) => {
            const imp = await deps.imps.readImp(id, trx);

            if (imp === null) {
              return buildGoneRefusal();
            }

            const denied = await change.by(trx, imp);

            if (denied !== null) {
              return denied;
            }

            const network = await store.readNetworkByName(change.network, trx);

            if (network === undefined) {
              return buildNoNetworkRefusal(change.network);
            }

            const isMember = await readMembership(trx, id, network.id);
            const owed = await partMembers(trx, network.id, [id]);

            return { networkID: network.id, isChanged: isMember, owed };
          }),
        undo: async (left) => {
          if (!left.isChanged) {
            return null;
          }

          const refused = await transact(async (trx) => {
            await deps.owed.removeOwed(trx, left.owed);

            return restoreMember(trx, id, left.networkID);
          });

          // an imp that is gone has left every network
          return refused === null || refused.code === 'NOT_FOUND'
            ? null
            : `the imp stays off ${change.network} (${refused.message})`;
        },
      });

      return isRefused(written) ? written : readNetwork(change.network, change.canSee);
    },

    readTrustWarnings: async (id, canSee) => {
      const imp = await deps.guests.readGuest(id);

      if (imp === undefined) {
        return buildGoneRefusal();
      }

      const joined = await store.readNetworks(id);

      const warnings: string[] = [];

      for (const networkName of joined) {
        const warning = await readTrustWarning(networkName, imp, canSee);

        if (warning !== null) {
          warnings.push(warning);
        }
      }

      return warnings;
    },

    requireNetworks: async (names) => {
      for (const name of new Set(names)) {
        const network = await store.readNetworkByName(name);

        if (network === undefined) {
          throw buildNotFoundError('network', name);
        }
      }
    },
  };
}

function toAPINetwork(network: NetworkRow, members: readonly PolicyGuest[]): Network {
  return {
    name: network.name,
    imps: members.map((member) => member.name),
    createdAt: new Date(network.created_at),
  };
}

function isOpen(mode: EgressMode | undefined): boolean {
  return mode !== undefined && EGRESS_MODE_TRAITS[mode].isOpen;
}

function isPublic(mode: EgressMode | undefined): boolean {
  return mode !== undefined && EGRESS_MODE_TRAITS[mode].isPublic;
}

function isBoxOrNone(mode: EgressMode | undefined): boolean {
  return (
    mode !== undefined && !EGRESS_MODE_TRAITS[mode].isOpen && !EGRESS_MODE_TRAITS[mode].isPublic
  );
}

// The imps the caller may see by name, then the number of the others, so a hidden imp is counted
// and never named.
function nameImps(members: readonly PolicyGuest[], canSee: CanSeeImp): string {
  const seen = members.filter((member) => canSee(member)).map((member) => member.name);
  const hidden = members.length - seen.length;

  if (hidden === 0) {
    return seen.join(', ');
  }

  const others = `${String(hidden)} other ${hidden === 1 ? 'imp' : 'imps'}`;

  return seen.length === 0 ? others : `${seen.join(', ')} and ${others}`;
}
