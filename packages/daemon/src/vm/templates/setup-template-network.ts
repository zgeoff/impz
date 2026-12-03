import { getErrorMessage } from '@impz/shared';
import { GUEST_TAP, buildTemplateNetnsName } from '../../host-net/net/constants';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { NetnsDevices } from '../../host-net/net/netns-devices';
import type { TapDevices } from '../../host-net/net/tap-devices';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { JailUser } from '../backends/firecracker/create-jails';

export interface TemplateNetworkDeps {
  readonly taps: TapDevices;

  // the devices of a namespace, and the name that the instance gives its namespaces, when
  // namespaces are on
  readonly netns?: { readonly devices: NetnsDevices; readonly instance: string } | null | undefined;
  readonly jail: JailUser | null;
}

export interface TemplateNetwork {
  readonly tap: string;

  // the namespace that holds the tap, or null for a tap on the host
  readonly netns: string | null;

  // takes the namespace away, and only logs a failure; a host tap stays, as it always has
  readonly remove: () => Promise<void>;
}

// The tap that the template build's guest attaches to. With namespaces on the guest runs in a
// namespace of its own, which holds only the tap and keeps the link-local address.
export async function setupTemplateNetwork(
  deps: Readonly<TemplateNetworkDeps>,
  address: Readonly<SlotAddress>,
): Promise<TemplateNetwork> {
  const namespaces = deps.netns ?? null;

  if (namespaces === null) {
    await deps.taps.setupTap(address, deps.jail);

    return { tap: address.tap, netns: null, remove: () => Promise.resolve() };
  }

  const netns = buildTemplateNetnsName(namespaces.instance);

  await namespaces.devices.setupStandalone({
    netns,
    tap: GUEST_TAP,
    owner: deps.jail === null ? null : { uid: deps.jail.uid, gid: deps.jail.gid },
    gatewayIp: address.hostIp,
    gatewayMac: address.hostMac,
    prefixLength: address.prefixLength,
  });

  return {
    tap: GUEST_TAP,
    netns,
    remove: async () => {
      try {
        await namespaces.devices.removeNamespace(netns, null);
      } catch (error) {
        getImpdLogger('boot').warning('template namespace {netns}: {error}', {
          netns,
          error: getErrorMessage(error),
        });
      }
    },
  };
}
