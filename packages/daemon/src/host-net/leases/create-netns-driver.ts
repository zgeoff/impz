import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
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

  const readPlan = async (
    lease: SlotLease,
    attachment: NetnsAttachment,
  ): Promise<NamespacePlan> => ({
    netns: attachment.netns,
    hostIf: attachment.hostIf,
    owner: await deps.readOwner(lease.impId),
    link: lease.link,
    outsideIp: lease.outsideIp,
    outsideIp6: lease.outsideIp6,
    ports: deps.ports,
    isOpen: lease.state === 'open',
  });

  const probePresent = async (lease: SlotLease): Promise<boolean> => {
    const attachment = lease.attachment;

    if (attachment.kind !== 'netns') {
      return false;
    }

    const plan = await readPlan(lease, attachment);

    return deps.devices.probeNamespace(plan);
  };

  const setupNamespace = async (lease: SlotLease): Promise<SlotLease> => {
    invariant(lease.attachment.kind === 'netns', 'only a namespace lease is built again');

    const plan = await readPlan(lease, lease.attachment);

    await deps.devices.setupNamespace(plan);

    return lease;
  };

  // The lease keeps its row, because a release would clear the egress rules, the broker's trust
  // and the wake proxy's listener. The row names the namespace before the build starts, so a crash
  // that leaves a veth where the tap was finds a lease that names it.
  const moveToNamespace = async (lease: SlotLease): Promise<SlotLease> => {
    const attachment = buildAttachment(lease.slot);

    const isHeld = await writeLeaseAttachment(deps.db, lease.leaseId, attachment);

    if (!isHeld) {
      throw new Error(`the lease of slot ${String(lease.slot)} is gone`);
    }

    const moved = { ...lease, attachment };

    const plan = await readPlan(moved, attachment);

    await deps.devices.setupNamespace(plan);

    return moved;
  };

  const setup = async (lease: SlotLease): Promise<SlotLease> => {
    const isPresent = await probePresent(lease);

    return match(pickNamespaceAction(lease.attachment, isPresent))
      .with('keep', async () => {
        // A kept namespace may hold the table of another state: a stop between the ruleset and the
        // row of an opening leaves one. The lease's row decides.
        if (lease.attachment.kind === 'netns') {
          const plan = await readPlan(lease, lease.attachment);

          await deps.devices.writeRuleset(plan);
        }

        return lease;
      })
      .with('build', () => setupNamespace(lease))
      .with('move', () => moveToNamespace(lease))
      .exhaustive();
  };

  return {
    canClose: true,
    buildAttachment,
    setup,
    open: async (lease) => {
      if (lease.attachment.kind === 'netns') {
        const plan = await readPlan(lease, lease.attachment);

        await deps.devices.writeRuleset(plan);
      }
    },
    restore: async (lease, isImpRunning) => {
      await match(lease.attachment.kind)
        .with('host-tap', () => hostTaps.restore(lease, isImpRunning))
        .with('netns', async () => {
          if (lease.state !== 'retiring') {
            await setup(lease);
          }
        })
        .with('datagram', () => {
          throw new Error('the netns network cannot restore a datagram lease');
        })
        .exhaustive();
    },
    remove: async (lease) => {
      await match(lease.attachment)
        .with({ kind: 'host-tap' }, () => hostTaps.remove(lease))
        .with({ kind: 'netns' }, (attachment) =>
          deps.devices.removeNamespace(attachment.netns, attachment.hostIf),
        )
        .with({ kind: 'datagram' }, () => {
          throw new Error('the netns network cannot release a datagram lease');
        })
        .exhaustive();
    },
  };
}
