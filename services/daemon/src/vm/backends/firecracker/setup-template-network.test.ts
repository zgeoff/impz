import { expect, test } from 'bun:test';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { NetnsDevices } from '../../../host-net/net/netns-devices';
import type { TapDevices } from '../../../host-net/net/tap-devices';
import { setupTemplateNetwork } from './setup-template-network';

function setupTest() {
  const events: string[] = [];

  const taps: TapDevices = {
    setupTap: (address) => {
      events.push(`tap up ${address.tap}`);

      return Promise.resolve();
    },
    removeTap: () => Promise.resolve(),
    readMac: () => null,
  };

  const devices: NetnsDevices = {
    setupNamespace: () => Promise.resolve(),
    setupStandalone: (plan) => {
      events.push(
        `standalone ${plan.netns} ${plan.tap} ${plan.gatewayIp}/${String(plan.prefixLength)}`,
      );

      return Promise.resolve();
    },
    removeNamespace: (netns) => {
      events.push(`remove ${netns}`);

      return Promise.resolve();
    },
    probeNamespace: () => Promise.resolve(false),
    writeRuleset: () => Promise.resolve(),
  };

  const address: SlotAddress = {
    slot: -1,
    tap: 'imp-tpl',
    hostIp: '169.254.255.253',
    guestIp: '169.254.255.254',
    prefixLength: 30,
    netmask: '255.255.255.252',
    guestMac: '06:00:a9:fe:ff:fe',
    hostMac: '06:01:a9:fe:ff:fd',
    guestIp6: null,
    tailnetPort: 0,
  };

  return { events, taps, devices, address };
}

test('#setupTemplateNetwork makes the host tap with namespaces off', async () => {
  const ctx = setupTest();

  const network = await setupTemplateNetwork({ taps: ctx.taps, jail: null }, ctx.address);

  expect([network.tap, network.netns, ctx.events]).toStrictEqual([
    'imp-tpl',
    null,
    ['tap up imp-tpl'],
  ]);
});

test('#setupTemplateNetwork builds a namespace of its own that holds the tap with namespaces on', async () => {
  const ctx = setupTest();

  const network = await setupTemplateNetwork(
    { taps: ctx.taps, netns: { devices: ctx.devices, instance: 'dev1' }, jail: null },
    ctx.address,
  );

  expect([network.tap, network.netns, ctx.events]).toStrictEqual([
    'tap0',
    'imp-dev1-tpl',
    ['standalone imp-dev1-tpl tap0 169.254.255.253/30'],
  ]);
});

test('#setupTemplateNetwork removes the namespace when asked', async () => {
  const ctx = setupTest();

  const network = await setupTemplateNetwork(
    { taps: ctx.taps, netns: { devices: ctx.devices, instance: 'dev1' }, jail: null },
    ctx.address,
  );

  await network.remove();

  expect(ctx.events.at(-1)).toBe('remove imp-dev1-tpl');
});
