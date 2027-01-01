import { statSync } from 'node:fs';
import { EGRESS_MODE_TRAITS, EgressModeSchema, formatImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildHostTapLink } from '../core/drivers/network/build-host-tap-link';
import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import type { SlotPlan } from '../core/drivers/network/derive-slot-address';
import { readHeldArtifacts } from '../core/files/artifacts/read-held-artifacts';
import type { Artifact, ArtifactHolder, ArtifactService } from '../core/files/artifacts/types';
import { readGuestLink } from '../core/life/leases/read-guest-link';
import { readSlotLease } from '../core/life/leases/read-slot-lease';
import { SnapshotMetaSchema, encodeSnapshotMeta } from '../core/life/saved-memory/snapshot-meta';
import type { SleepMemory, SleepMemoryRecord } from '../core/life/saved-memory/types';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { HostFacts, Trx } from '../core/tables/types';
import type { Imp } from '../core/write-imp/imp';
import { readStoredImp } from '../core/write-imp/read-stored-imp';
import { readTapMac } from '../drivers/network/create-tap-devices';
import type { ImpDatabase, ImpTransaction } from '../platform/db/open-database';
import type { PolicyStore } from '../services/network-policy/types';
import { buildSystemDrivePath } from '../vm/storage/build-imp-paths';
import type { StorageBackend } from '../vm/storage/storage-backend';
import type { DepartedMemory } from './assemble-moves';
import { collectMemoryMismatches } from './collect-memory-mismatches';
import { pickGatewayTapMismatch } from './pick-gateway-tap-mismatch';

type LeavingImp = Pick<Imp, 'id' | 'name' | 'project' | 'slot'>;

export interface DepartingMemoryDeps {
  readonly db: ImpDatabase;
  readonly config: { readonly dataDir: string; readonly subnet: SlotPlan['subnet'] };
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact'>;
  readonly storage: Pick<StorageBackend, 'openPart'>;
  readonly policies: Pick<PolicyStore, 'readNetworks' | 'readPolicy'>;
  readonly readFacts: () => HostFacts;
  readonly readTapMac?: ((tap: string) => string | null) | undefined;
  readonly readNetnsTapMac: (netns: string, tap: string) => Promise<string | null>;
}

// The memory of a sleeping imp that leaves. The target wakes it as it is, so whatever it names of
// this host has to be the same there.
export function createDepartingMemory(deps: DepartingMemoryDeps) {
  // The tap that carries the guest's gateway MAC: the one in its namespace when its lease has one,
  // and the slot's host tap otherwise.
  const readGatewayMismatch = async (imp: LeavingImp): Promise<string | null> => {
    const lease = await readSlotLease(deps.db, { impId: imp.id });

    if (lease?.attachment.kind === 'netns') {
      const netns = lease.attachment.netns;
      const tap = lease.attachment.tap;

      const mac = await deps.readNetnsTapMac(netns, tap);

      return pickGatewayTapMismatch({
        place: 'netns',
        name: tap,
        mac,
        gatewayMac: lease.link.gatewayMac,
      });
    }

    const address = deriveSlotAddress(imp.slot, { subnet: deps.config.subnet, portBase: 0 });
    const readMac = deps.readTapMac ?? readTapMac;

    return pickGatewayTapMismatch({
      place: 'host',
      name: address.tap,
      mac: readMac(address.tap),
      gatewayMac: address.hostMac,
    });
  };

  const readLink = async (impID: string) => {
    const lease = await readSlotLease(deps.db, { impId: impID });

    if (lease !== null) {
      return lease.link;
    }

    const link = await readGuestLink(deps.db, impID);

    if (link !== null) {
      return link;
    }

    const imp = await readStoredImp(deps.db, impID);

    invariant(imp, `the imp ${impID} is here while its memory is on offer`);

    return buildHostTapLink(
      deriveSlotAddress(imp.slot, { subnet: deps.config.subnet, portBase: 0 }),
    );
  };

  const describe = async (artifact: Artifact): Promise<DepartedMemory> => {
    const impID = artifact.origin?.impId ?? null;

    invariant(impID !== null, `the sleep memory ${artifact.id} names its imp`);

    const meta = SnapshotMetaSchema.parse(artifact.meta);

    const memory = await deps.storage.openPart(artifact.storageKey, 'mem');
    const state = await deps.storage.openPart(artifact.storageKey, 'vmstate');

    return {
      notes: z.json().parse({ meta: encodeSnapshotMeta(meta), link: await readLink(impID) }),
      memoryBytes: statSync(memory).size,
      paths: {
        memory,
        state,
        systemDrive: buildSystemDrivePath(deps.config.dataDir, meta.systemDrive),
      },
    };
  };

  const checkNetworks = async (imp: LeavingImp, trx?: Trx): Promise<Refused | null> => {
    const networks = await deps.policies.readNetworks(imp.id, trx);

    return networks.length > 0
      ? buildRefused(
          'ON_NETWORK',
          `${formatImpRef(imp)} sleeps on private networks (${networks.join(', ')}): take it off them with impz networks leave, or move it cold with impz move --stop`,
        )
      : null;
  };

  return {
    checkNetworks,

    // Finds the memory that a move takes, or why the target can't wake it
    checkMemory: async (
      imp: LeavingImp,
      there: HostFacts,
    ): Promise<SleepMemoryRecord | Refused> => {
      const name = formatImpRef(imp);

      const saved = await deps.sleepMemory.read(imp.id);

      if (saved === null) {
        return refuseCold(name, ['it has no whole memory to send']);
      }

      // The memory of a fork holds the source's identity and names the source's disk, which only the
      // fork's own first wake on this host claims and patches.
      if (saved.meta.fork !== undefined) {
        return buildRefused(
          'NEVER_WOKEN',
          `${name} has not woken since it was forked: wake it once first, or move it cold with impz move --stop`,
        );
      }

      const onNetwork = await checkNetworks(imp);

      if (onNetwork !== null) {
        return onNetwork;
      }

      const policy = await deps.policies.readPolicy(imp.id);
      const gateway = await readGatewayMismatch(imp);

      const mismatches = [
        ...collectMemoryMismatches(saved.meta, deps.readFacts(), there, isOpenMode(policy.mode)),
        ...(gateway === null ? [] : [gateway]),
      ];

      return mismatches.length > 0 ? refuseCold(name, mismatches) : saved;
    },

    holdMemory: async (
      trx: ImpTransaction,
      saved: SleepMemoryRecord,
      holder: ArtifactHolder,
    ): Promise<Refused | null> => {
      const held = await deps.artifacts.holdArtifact(saved.artifact.id, { holder }, trx);

      return held.kind === 'refused'
        ? buildRefused('CONFLICT', `the memory of the imp is gone: ${held.refusal.code}`)
        : null;
    },

    readMemory: async (holder: ArtifactHolder): Promise<DepartedMemory | null> => {
      const [artifact] = await readHeldArtifacts(deps.db, holder, 'sleep');

      return artifact === undefined ? null : describe(artifact);
    },
  };
}

function refuseCold(name: string, reasons: readonly string[]): Refused {
  return buildRefused(
    'COLD',
    `${name} can't move with its memory: ${reasons.join('; ')}. impz move --stop moves it cold`,
  );
}

function isOpenMode(egressMode: string): boolean {
  const mode = EgressModeSchema.safeParse(egressMode);

  return mode.success && EGRESS_MODE_TRAITS[mode.data].isOpen;
}
