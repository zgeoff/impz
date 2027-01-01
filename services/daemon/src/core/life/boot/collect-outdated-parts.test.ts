import { expect, test } from 'bun:test';
import { collectOutdatedParts } from './collect-outdated-parts';

test('it finds nothing outdated in a VM booted as the host boots now', () => {
  const host = { firecrackerVersion: 'v1.16.1', guestKernel: '6.1.1', systemDrive: 'drive-2' };

  expect(collectOutdatedParts(host, host)).toStrictEqual([]);
});

test('it names each part the host has a newer one of', () => {
  expect(
    collectOutdatedParts(
      { firecrackerVersion: 'v0.0.1', guestKernel: 'old', systemDrive: 'old' },
      { firecrackerVersion: 'v1.16.1', guestKernel: '6.1.1', systemDrive: 'drive-2' },
    ),
  ).toStrictEqual(['firecracker', 'kernel', 'agent']);
});

test.each([
  ['no prefix', null],
  ['a prefix left out by an older impd', undefined],
])('it names ipv6 for a VM with %s on a host with IPv6', (_label, ipv6Prefix) => {
  const parts = { firecrackerVersion: 'v1.16.1', guestKernel: '6.1.1', systemDrive: 'drive-2' };
  const host = { ...parts, ipv6Prefix: 'fd12:3456:789a::/64' };

  expect(collectOutdatedParts({ ...parts, ipv6Prefix }, host)).toStrictEqual(['ipv6']);
});

test('it names no ipv6 when the host has IPv6 off', () => {
  const parts = { firecrackerVersion: 'v1.16.1', guestKernel: '6.1.1', systemDrive: 'drive-2' };
  const vm = { ...parts, ipv6Prefix: 'fd12:3456:789a::/64' };

  expect(collectOutdatedParts(vm, { ...parts, ipv6Prefix: null })).toStrictEqual([]);
});
