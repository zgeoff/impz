import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { WarmHost } from '@impz/api';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import { readNetnsTapMac } from '../../host-net/net/read-netns-tap-mac';
import { readTapMac } from '../../host-net/net/tap-devices';
import type { EgressService } from '../../network/egress/egress-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import { listNetworkMembers } from '../../platform/db/list-networks';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readGuestLink } from '../../platform/db/read-guest-link';
import { readSlotLease } from '../../platform/db/read-slot-lease';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { SnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import type { MoveHeader } from './move-header';
import { pickGatewayTapMismatch } from './pick-gateway-tap-mismatch';
import { buildWarmMove } from './read-warm-host';

interface WarmSendDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet'>;
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
  readonly egress: Pick<EgressService, 'readPolicy' | 'readAnswers'>;
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;
}

export interface WarmParts {
  readonly meta: SnapshotMeta;
  readonly isDriveIncluded: boolean;

  // where the sleep artifact keeps its files
  readonly vmstate: string;
  readonly memFile: string;
}

export async function readWarmHeader(
  deps: WarmSendDeps,
  imp: ImpRecord,
  warm: WarmParts,
): Promise<NonNullable<MoveHeader['warm']>> {
  const egress = await deps.egress.readPolicy({ kind: 'resolved', imp });
  const lease = await readSlotLease(deps.db, { impId: imp.id });
  const storedLink = await readGuestLink(deps.db, imp.id);

  return {
    move: buildWarmMove(imp.slot, egress.mode, warm.meta, deps.readWarmHost()),
    meta: warm.meta,
    vm: readVmIdentity(deps.storage.resolveImpPaths(imp.id)),
    isDriveIncluded: warm.isDriveIncluded,
    link: lease?.link ?? storedLink,
    answers: EGRESS_MODE_TRAITS[egress.mode].hasAllowList ? deps.egress.readAnswers(imp.slot) : [],
  };
}

// What stops this host from sending the imp's memory, whatever the target: the gateway tap, a fork's
// memory, and the private networks.
export async function readLocalWarmMismatches(
  deps: Pick<WarmSendDeps, 'config' | 'db' | 'readTapMac' | 'readNetnsTapMac'>,
  imp: ImpRecord,
  meta: SnapshotMeta,
): Promise<string[]> {
  const mismatches: string[] = [];

  // The guest knows its gateway by this tap's MAC, so the target's tap for
  // the slot must carry the same one.
  const address = deriveSlotAddress(imp.slot, { subnet: deps.config.subnet, portBase: 0 });

  const lease = await readSlotLease(deps.db, { impId: imp.id });
  const tap = await readGatewayTap(deps, lease, address);

  const tapMismatch = pickGatewayTapMismatch(tap);

  if (tapMismatch !== null) {
    mismatches.push(tapMismatch);
  }

  // The memory of a fork holds the source's identity and names the source's disk, which only the
  // fork's own first wake on this host claims and patches.
  if (meta.fork !== undefined) {
    mismatches.push('its memory is a fork whose first wake has not run');
  }

  const members = await listNetworkMembers(deps.db);

  const networks = members
    .filter((member) => member.impId === imp.id)
    .map((member) => member.network);

  if (networks.length > 0) {
    mismatches.push(`it is on private networks (${networks.join(', ')}); impz net leave first`);
  }

  return mismatches;
}

// The tap that carries the guest's gateway MAC: the one in its namespace when its lease has one,
// and the slot's host tap otherwise.
async function readGatewayTap(
  deps: Pick<WarmSendDeps, 'readTapMac' | 'readNetnsTapMac'>,
  lease: Readonly<SlotLease> | null,
  address: Readonly<SlotAddress>,
): Promise<Parameters<typeof pickGatewayTapMismatch>[0]> {
  if (lease?.attachment.kind === 'netns') {
    const mac = await (deps.readNetnsTapMac ?? readNetnsTapMac)(
      lease.attachment.netns,
      lease.attachment.tap,
    );

    return { place: 'netns', name: lease.attachment.tap, mac, gatewayMac: lease.link.gatewayMac };
  }

  return {
    place: 'host',
    name: address.tap,
    mac: (deps.readTapMac ?? readTapMac)(address.tap),
    gatewayMac: address.hostMac,
  };
}
