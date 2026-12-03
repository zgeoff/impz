import type { ImpDatabase } from '../../platform/db/open-database';
import { writeLeaseAttachment } from '../../platform/db/write-lease-attachment';
import type { NamespaceOwner, NamespacePlan } from '../net/build-namespace-steps';
import type { GatewayPorts } from '../net/build-netns-ruleset';
import { GUEST_TAP, buildNetnsName } from '../net/constants';
import type { SlotAddress } from '../net/derive-slot-address';
import type { NetnsDevices } from '../net/netns-devices';
import type { TapDevices } from '../net/tap-devices';
import type { AttachmentDriver } from './attachment-driver';
import { createHostTapDriver } from './create-host-tap-driver';
import { pickNamespaceAction } from './pick-namespace-action';
import type { NetAttachment, SlotLease } from './types';

export interface NetnsDriverDeps {
  readonly db: ImpDatabase;
  readonly devices: NetnsDevices;
  readonly taps: TapDevices;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly readOwner: (impId: string) => Promise<NamespaceOwner | null>;

  // names the namespaces, so two instances' namespaces read apart
  readonly instance: string;
  readonly ports: GatewayPorts;
}

type NetnsAttachment = Extract<NetAttachment, { kind: 'netns' }>;

// The driver when namespaces are on. A lease from before them stays a host tap until its imp next
// boots or wakes, so the driver still handles that kind.
export function createNetnsDriver(deps: Readonly<NetnsDriverDeps>): AttachmentDriver {
  const hostTaps = createHostTapDriver(deps);

  const buildAttachment = (slot: number): NetnsAttachment => ({
    kind: 'netns',
    netns: buildNetnsName(deps.instance, slot),
    tap: GUEST_TAP,
    hostIf: deps.findAddress(slot).tap,
  });

  const createNamespace = async (lease: SlotLease, attachment: NetnsAttachment): Promise<void> => {
    const plan: NamespacePlan = {
      netns: attachment.netns,
      hostIf: attachment.hostIf,
      owner: await deps.readOwner(lease.impId),
      link: lease.link,
      outsideIp: lease.outsideIp,
      outsideIp6: lease.outsideIp6,
      ports: deps.ports,
    };

    await deps.devices.setupNamespace(plan);
  };

  const setup = async (lease: SlotLease): Promise<SlotLease> => {
    const current = lease.attachment;

    const isPresent =
      current.kind === 'netns' && deps.devices.probeNamespace(current.netns, current.hostIf);

    const action = pickNamespaceAction(current, isPresent);

    if (action === 'keep') {
      return lease;
    }

    if (action === 'build' && current.kind === 'netns') {
      await createNamespace(lease, current);

      return lease;
    }

    // The imp keeps its slot, address and link, so the lease keeps its row and only its attachment
    // changes: a release would clear the egress rules, the broker's trust and the proxy's listener.
    // The veth's host end has the tap's name, so the build removes the tap.
    const attachment = buildAttachment(lease.slot);

    await createNamespace(lease, attachment);
    await writeLeaseAttachment(deps.db, lease.leaseId, attachment);

    return { ...lease, attachment };
  };

  return {
    buildAttachment,
    setup,
    restore: async (lease, isImpRunning) => {
      if (lease.attachment.kind === 'host-tap') {
        await hostTaps.restore(lease, isImpRunning);

        return;
      }

      if (lease.state !== 'retiring') {
        await setup(lease);
      }
    },
    remove: async (lease) => {
      if (lease.attachment.kind === 'host-tap') {
        await hostTaps.remove(lease);

        return;
      }

      if (lease.attachment.kind === 'netns') {
        await deps.devices.removeNamespace(lease.attachment.netns, lease.attachment.hostIf);

        return;
      }

      throw new Error(`the netns network cannot release a ${lease.attachment.kind} lease`);
    },
  };
}
