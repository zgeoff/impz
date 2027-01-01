import { expect, test } from 'bun:test';
import { readAgentFixture } from '@impz/shared/test-utils/read-agent-fixture';
import * as z from 'zod';
import { buildHostTapLink } from '../../../core/drivers/network/build-host-tap-link';
import { parsePrefix64 } from '../../../core/drivers/network/derive-guest-ip6';
import { deriveSlotAddress, parseSubnet } from '../../../core/drivers/network/derive-slot-address';
import { buildBootArgs } from './build-boot-args';

test('#buildBootArgs builds the kernel cmdline with the slot addressing', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(
    buildBootArgs({
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'id',
      hostname: 'dev',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 1024,
      dns: ['1.1.1.1', '8.8.8.8'],
      isIdentityReset: false,
      link: buildHostTapLink(address),
    }),
  ).toBe(
    'console=ttyS0 quiet loglevel=5 reboot=k panic=1 pci=off i8042.noaux i8042.nomux i8042.nopnp i8042.dumbkbd root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.id=id imp.hostname=dev imp.ip=10.66.0.14/30 imp.gw=10.66.0.13 imp.dns=1.1.1.1,8.8.8.8',
  );
});

test('#buildBootArgs quiets the kernel console but keeps warnings on ttyS0', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  const tokens = buildBootArgs({
    arch: 'x86_64',
    kernelPath: '/k',
    systemDrivePath: '/s',
    address,
    impId: 'id',
    hostname: 'dev',
    vcpus: 2,
    memoryMib: 1024,
    maxMemoryMib: 1024,
    dns: ['1.1.1.1'],
    isIdentityReset: false,
    link: buildHostTapLink(address),
  }).split(' ');

  expect(tokens).toContain('quiet');
  expect(tokens.indexOf('loglevel=5')).toBeGreaterThan(tokens.indexOf('quiet'));
  expect(tokens).toContain('console=ttyS0');
});

test('#buildBootArgs asks for no identity reset on a later boot', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(
    buildBootArgs({
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'id',
      hostname: 'dev',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 1024,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
      link: buildHostTapLink(address),
    }),
  ).not.toInclude('imp.reset_identity');
});

test('#buildBootArgs asks for an identity reset on the first boot of a template copy', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(
    buildBootArgs({
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'id',
      hostname: 'dev',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 1024,
      dns: ['1.1.1.1'],
      isIdentityReset: true,
      link: buildHostTapLink(address),
    }),
  ).toEndWith(' imp.dns=1.1.1.1 imp.reset_identity=1');
});

test('#buildBootArgs builds the cmdline the agent reads whole (agent/internal/contract)', () => {
  const prefix6 = parsePrefix64('fd12:3456:789a::/64');
  const subnet = parseSubnet('10.66.0.0/16');
  const address = deriveSlotAddress(3, { subnet, portBase: 20_000, prefix6 });

  expect(
    buildBootArgs({
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'imp_01hx',
      hostname: 'web',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 4096,
      dns: ['10.66.0.13', '1.1.1.1'],
      isIdentityReset: true,
      link: buildHostTapLink(address),
    }),
  ).toBe(
    z.object({ boot_args: z.string() }).parse(readAgentFixture('host/cmdline.json')).boot_args,
  );
});

test('#buildBootArgs names the /128 and the gateway fe80::1 with IPv6', () => {
  const prefix6 = parsePrefix64('fd12:3456:789a::/64');
  const subnet = parseSubnet('10.66.0.0/16');
  const address = deriveSlotAddress(3, { subnet, portBase: 20_000, prefix6 });

  expect(
    buildBootArgs({
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'id',
      hostname: 'dev',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 1024,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
      link: buildHostTapLink(address),
    }),
  ).toEndWith(
    ' imp.ip=10.66.0.14/30 imp.gw=10.66.0.13 imp.ip6=fd12:3456:789a::a42:e/128 imp.gw6=fe80::1 imp.dns=1.1.1.1',
  );
});

test('#buildBootArgs onlines hot-plugged memory movable for an elastic imp', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(
    buildBootArgs({
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'id',
      hostname: 'dev',
      vcpus: 2,
      memoryMib: 256,
      maxMemoryMib: 1024,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
      link: buildHostTapLink(address),
    }),
  ).toEndWith(' imp.dns=1.1.1.1 memhp_default_state=online_movable');
});

test('#buildBootArgs leaves hot-plugged memory alone for an imp that does not grow', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(
    buildBootArgs({
      arch: 'x86_64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'id',
      hostname: 'dev',
      vcpus: 2,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
      link: buildHostTapLink(address),
    }),
  ).not.toInclude('memhp_default_state');
});

test('#buildBootArgs leaves out pci=off and the i8042 options for an arm64 guest', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(
    buildBootArgs({
      arch: 'arm64',
      kernelPath: '/k',
      systemDrivePath: '/s',
      address,
      impId: 'id',
      hostname: 'dev',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 1024,
      dns: ['1.1.1.1', '8.8.8.8'],
      isIdentityReset: false,
      link: buildHostTapLink(address),
    }),
  ).toBe(
    'console=ttyS0 quiet loglevel=5 reboot=k panic=1 root=/dev/vdb rootfstype=squashfs ro init=/imp-agent imp.id=id imp.hostname=dev imp.ip=10.66.0.14/30 imp.gw=10.66.0.13 imp.dns=1.1.1.1,8.8.8.8',
  );
});

test('#buildBootArgs carries the fixed inside link of a namespace lease, not the slot address', () => {
  const address = deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  const args = buildBootArgs({
    arch: 'x86_64',
    kernelPath: '/k',
    systemDrivePath: '/s',
    address,
    impId: 'id',
    hostname: 'dev',
    vcpus: 2,
    memoryMib: 1024,
    maxMemoryMib: 1024,
    dns: ['1.1.1.1'],
    isIdentityReset: false,
    link: {
      ip: '10.0.0.2/30',
      gateway: '10.0.0.1',
      mac: '06:00:0a:00:00:02',
      gatewayMac: '06:00:0a:00:00:01',
      ip6: 'fd00:696d:70::2/64',
      gateway6: 'fd00:696d:70::1',
    },
  });

  expect(
    args.split(' ').filter((token) => token.startsWith('imp.ip') || token.startsWith('imp.gw')),
  ).toStrictEqual([
    'imp.ip=10.0.0.2/30',
    'imp.gw=10.0.0.1',
    'imp.ip6=fd00:696d:70::2/64',
    'imp.gw6=fd00:696d:70::1',
  ]);
});
