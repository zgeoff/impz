import { AttachmentSchema } from '../../core/drivers/network/attachment-schema';
import { GuestLinkSchema } from '../../core/drivers/network/guest-link-schema';
import type { DeviceLease, NetworkDriver } from '../../core/drivers/network/types';
import type { AttachmentDriver } from '../../host-net/leases/attachment-driver';
import { pickColdBootLink } from '../../host-net/leases/pick-cold-boot-link';
import type { NamespacePlan } from '../../host-net/net/build-namespace-steps';
import type { GatewayPorts } from '../../host-net/net/build-netns-ruleset';
import { GUEST_TAP, buildNetnsName } from '../../host-net/net/constants';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { NetnsDevices } from '../../host-net/net/netns-devices';
import type { TapDevices } from '../../host-net/net/tap-devices';

export interface LinuxNetworkDeps {
  readonly taps: TapDevices;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly namespace: {
    readonly devices: NetnsDevices;
    readonly instance: string;
    readonly ports: GatewayPorts;
  } | null;
}

export function createLinuxNetworkDriver(deps: Readonly<LinuxNetworkDeps>): AttachmentDriver {
  const namespace = deps.namespace;
  const findAddress = deps.findAddress;

  const getColdLink = (address: SlotAddress) =>
    pickColdBootLink(namespace !== null, address.guestIp6 !== null, address);

  const buildPlan = (device: DeviceLease, isOpen: boolean) => {
    const attachment = AttachmentSchema.parse(device.attachment);

    if (namespace === null || attachment.kind !== 'netns') {
      throw new Error(`cannot configure a namespace for a ${attachment.kind} lease on this host`);
    }

    const plan: NamespacePlan = {
      netns: attachment.netns,
      hostIf: attachment.hostIf,
      owner: device.owner,
      link:
        device.guestLink === null
          ? getColdLink(findAddress(device.slot))
          : GuestLinkSchema.parse(device.guestLink),
      outsideIp: device.address,
      outsideIp6: device.address6,
      ports: namespace.ports,
      isOpen,
    };

    return { plan, netns: namespace.devices };
  };

  const setUp: NetworkDriver['setUp'] = async (device, state) => {
    const attachment = AttachmentSchema.parse(device.attachment);

    if (attachment.kind === 'host-tap') {
      if (state === 'shut') {
        throw new Error("a host tap cannot close the guest's network");
      }

      await deps.taps.setupTap({ ...findAddress(device.slot), tap: attachment.tap }, device.owner);

      return;
    }

    const setup = buildPlan(device, state === 'open');

    const present = await setup.netns.probeNamespace(setup.plan);

    if (present) {
      await setup.netns.writeRuleset(setup.plan);

      return;
    }

    await setup.netns.setupNamespace(setup.plan);
  };

  const writeRuleset = async (device: DeviceLease, isOpen: boolean) => {
    const setup = buildPlan(device, isOpen);

    await setup.netns.writeRuleset(setup.plan);
  };

  return {
    canClose: namespace !== null,
    buildAttachment: (slot) =>
      namespace === null
        ? { kind: 'host-tap', tap: findAddress(slot).tap }
        : {
            kind: 'netns',
            netns: buildNetnsName(namespace.instance, slot),
            tap: GUEST_TAP,
            hostIf: findAddress(slot).tap,
          },
    buildLease: (leaseID, impID, slot) => {
      const address = findAddress(slot);

      return {
        leaseID,
        impID,
        slot,
        address: address.guestIp,
        address6: address.guestIp6,
        gateway: getColdLink(address).gateway,
      };
    },
    setUp,
    openLease: (lease) => writeRuleset(lease, true),
    shutLease: (lease) => writeRuleset(lease, false),
    restoreAll: async (leases) => {
      for (const saved of leases) {
        const lease = saved.lease;
        const state = saved.state;

        if (state === 'leaving') {
          continue;
        }

        const attachment = AttachmentSchema.parse(lease.attachment);

        if (attachment.kind === 'host-tap' && !lease.isRunning) {
          continue;
        }

        await setUp(lease, state);
      }
    },
    removeDevice: async (target, current) => {
      const device = current.lease;

      if (
        current.state !== 'leaving' ||
        device.slot !== target.slot ||
        device.leaseID !== target.leaseID ||
        device.impID !== target.impID
      ) {
        return;
      }

      const attachment = AttachmentSchema.parse(device.attachment);

      if (attachment.kind === 'host-tap') {
        await deps.taps.removeTap(attachment.tap);
      } else {
        if (namespace === null || attachment.kind !== 'netns') {
          throw new Error(`cannot remove a ${attachment.kind} lease on this host`);
        }

        await namespace.devices.removeNamespace(attachment.netns, attachment.hostIf);
      }
    },
  };
}
