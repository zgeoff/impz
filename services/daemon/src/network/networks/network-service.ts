import { EGRESS_MODE_TRAITS, formatImpRef } from '@impz/api';
import type { EgressMode, Network, NetworkJoin } from '@impz/api';
import type { ImpCheckpointHooks } from '../../imps/imps/imp-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import {
  listNetworkMembers,
  listNetworks,
  readNetworkByName,
  removeMember,
  removeNetwork,
  writeMember,
  writeNetwork,
  writeNetworkWithMembers,
} from '../../platform/db/list-networks';
import type { NetworkMember, NetworkRecord } from '../../platform/db/list-networks';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { listEgressSlots } from '../../platform/db/read-egress-policy';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveGuard, RequireLiveCredential } from '../../platform/db/types';
import {
  buildConflictError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import type { EgressService } from '../egress/egress-service';

export interface NetworkDeps {
  readonly requireLiveCredential: RequireLiveCredential;
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly egress: Pick<EgressService, 'changeNetworks'>;

  readonly imps: Pick<ImpCheckpointHooks, 'withImp'>;
}

// An imp is told by its ID, because imps in different projects share a name.
type CanSeeImp = (impId: string) => boolean;

type Member = Pick<NetworkMember, 'impId' | 'name'>;

export interface NetworkService {
  readonly listNetworks: (canSee: CanSeeImp) => Promise<Network[]>;
  readonly createNetwork: (name: string, guard?: LiveGuard) => Promise<Network>;
  readonly removeNetwork: (name: string, guard?: LiveGuard) => Promise<void>;

  // `canSee` says by ID which imps the caller may see; the answer names no other imp
  readonly joinNetwork: (
    network: string,
    imp: ImpTarget,
    canSee: CanSeeImp,
  ) => Promise<NetworkJoin>;
  readonly leaveNetwork: (network: string, imp: ImpTarget, canSee: CanSeeImp) => Promise<Network>;

  readonly readTrustWarnings: (imp: ImpTarget, canSee: CanSeeImp) => Promise<string[]>;

  readonly resolveNetworkIds: (names: readonly string[]) => Promise<string[]>;

  readonly writeMissingNetworks: (
    names: readonly string[],
  ) => Promise<{ readonly ids: readonly string[]; readonly created: readonly string[] }>;

  readonly removeEmptyNetworks: (names: readonly string[]) => Promise<void>;
}

const TRUSTS_OPEN = 'a public, box or none imp trusts its open peers';
const TRUSTS_PUBLIC = 'a box or none imp trusts its public peers';

export function createNetworkService(deps: NetworkDeps): NetworkService {
  const db = deps.db;

  // impd's own work names no caller
  const requireLive = async (trx: ImpQueries, caller: ImpTarget['caller']) => {
    if (caller !== undefined) {
      await deps.requireLiveCredential(trx, caller, deps.now());
    }
  };

  const requireNetwork = async (name: string): Promise<NetworkRecord> => {
    const network = await readNetworkByName(db, name);

    if (network === undefined) {
      throw buildNotFoundError('network', name);
    }

    return network;
  };

  const requireImp = async (target: ImpTarget): Promise<ImpRecord> => {
    const imp = await readImpByTarget(db, target);

    if (imp === undefined) {
      throw buildNotFoundError('imp', formatImpTarget(target));
    }

    return imp;
  };

  const requireWritten = async (name: string): Promise<NetworkRecord> => {
    const network = await writeNetwork(db, name);

    if (network === null) {
      throw buildConflictError('network', name);
    }

    return network;
  };

  const removeEmpty = async (names: readonly string[]): Promise<void> => {
    for (const name of names) {
      const network = await readNetworkByName(db, name);

      if (network !== undefined && network.imps.length === 0) {
        await removeNetwork(db, network.id);
      }
    }
  };

  const readTrustWarning = async (
    networkName: string,
    imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>,
    canSee: CanSeeImp,
  ): Promise<string | null> => {
    const impName = formatImpRef(imp);

    await requireNetwork(networkName);

    const slots = await listEgressSlots(db);

    const modes = new Map(slots.map((slot) => [slot.impId, slot.policy.mode]));

    const members = await readMembers(networkName);

    const others = members.filter((member) => member.impId !== imp.id);
    const mode = modes.get(imp.id);
    const open = others.filter((member) => isOpen(modes.get(member.impId)));
    const closed = others.filter((member) => !isOpen(modes.get(member.impId)));
    const publics = others.filter((member) => isPublic(modes.get(member.impId)));
    const boxed = others.filter((member) => isBoxOrNone(modes.get(member.impId)));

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

  const readMembers = async (networkName: string): Promise<Member[]> => {
    const members = await listNetworkMembers(db);

    return members.filter((member) => member.network === networkName);
  };

  const readNetwork = async (name: string, canSee: CanSeeImp): Promise<Network> => {
    const network = await requireNetwork(name);
    const members = await readMembers(name);

    return toApiNetwork(
      network,
      members.filter((member) => canSee(member.impId)),
    );
  };

  return {
    listNetworks: async (canSee) => {
      const networks = await listNetworks(db);
      const members = await listNetworkMembers(db);

      return networks.map((network) =>
        toApiNetwork(
          network,
          members.filter((member) => member.network === network.name && canSee(member.impId)),
        ),
      );
    },

    createNetwork: async (name, guard) => {
      const network = await deps.egress.changeNetworks({
        write: () => writeNetwork(db, name, guard),
        undo: async (created) => {
          if (created !== null) {
            await removeNetwork(db, created.id);
          }
        },
      });

      if (network === null) {
        throw buildConflictError('network', name);
      }

      return toApiNetwork(network, []);
    },

    removeNetwork: async (name, guard) => {
      const network = await requireNetwork(name);

      await deps.egress.changeNetworks({
        write: async () => {
          const members = await listNetworkMembers(db);

          await removeNetwork(db, network.id, guard);

          return members.filter((member) => member.network === name).map((member) => member.impId);
        },
        undo: (impIds) => writeNetworkWithMembers(db, network, impIds),
      });
    },

    joinNetwork: async (networkName, target, canSee) => {
      const network = await requireNetwork(networkName);

      const joinedImp = await deps.imps.withImp(target, async (imp) => {
        await deps.egress.changeNetworks({
          write: () =>
            writeMember(db, network.id, imp.id, (trx) => requireLive(trx, target.caller)),
          undo: async (added) => {
            if (added) {
              await removeMember(db, network.id, imp.id);
            }
          },
        });

        return { id: imp.id, project: imp.project, name: imp.name };
      });

      const joined = await readNetwork(networkName, canSee);
      const warning = await readTrustWarning(networkName, joinedImp, canSee);

      return { ...joined, warning };
    },

    leaveNetwork: async (networkName, target, canSee) => {
      const network = await requireNetwork(networkName);
      const imp = await requireImp(target);

      const impId = imp.id;

      await deps.egress.changeNetworks({
        write: () => removeMember(db, network.id, impId, (trx) => requireLive(trx, target.caller)),
        undo: async (removed) => {
          if (removed) {
            await writeMember(db, network.id, impId);
          }
        },
      });

      return readNetwork(networkName, canSee);
    },

    readTrustWarnings: async (target, canSee) => {
      const imp = await requireImp(target);
      const members = await listNetworkMembers(db);

      const warnings: string[] = [];
      const joined = members.filter((member) => member.impId === imp.id);

      for (const networkName of new Set(joined.map((member) => member.network))) {
        const warning = await readTrustWarning(networkName, imp, canSee);

        if (warning !== null) {
          warnings.push(warning);
        }
      }

      return warnings;
    },

    resolveNetworkIds: async (names) => {
      const ids: string[] = [];

      for (const name of new Set(names)) {
        const network = await requireNetwork(name);

        ids.push(network.id);
      }

      return ids;
    },

    writeMissingNetworks: (names) =>
      deps.egress.changeNetworks({
        write: async () => {
          const ids: string[] = [];
          const created: string[] = [];

          for (const name of new Set(names)) {
            const found = await readNetworkByName(db, name);

            if (found !== undefined) {
              ids.push(found.id);
              continue;
            }

            const network = await requireWritten(name);

            ids.push(network.id);
            created.push(name);
          }

          return { ids, created };
        },
        undo: (written) => removeEmpty(written.created),
      }),

    removeEmptyNetworks: async (names) => {
      await deps.egress.changeNetworks({ write: () => removeEmpty(names), undo: async () => {} });
    },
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
function nameImps(members: readonly Member[], canSee: CanSeeImp): string {
  const seen = members.filter((member) => canSee(member.impId)).map((member) => member.name);
  const hidden = members.length - seen.length;

  if (hidden === 0) {
    return seen.join(', ');
  }

  const others = `${String(hidden)} other ${hidden === 1 ? 'imp' : 'imps'}`;

  return seen.length === 0 ? others : `${seen.join(', ')} and ${others}`;
}

function toApiNetwork(network: Readonly<NetworkRecord>, members: readonly Member[]): Network {
  return {
    name: network.name,
    imps: members.map((member) => member.name),
    createdAt: network.createdAt,
  };
}
