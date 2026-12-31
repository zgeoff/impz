import { expect, test } from 'bun:test';
import type { MemoryIdentity } from '../../../core/drivers/vm/types';
import { findIncompatibility } from './find-incompatibility';

function setupTest() {
  const host: MemoryIdentity = {
    vmm: 'firecracker',
    arch: 'x86_64',
    vmmVersion: 'v1.17.0',
    formatVersion: 'v12.0.0',
    hostBuild: '6.12.0',
    cpuTemplate: 'none',
    cpu: { model: 'AMD EPYC', flags: 'a'.repeat(64) },
    guestKernel: 'k'.repeat(64),
    systemDrive: 'd'.repeat(64),
    systemDrivePath: '/data/system/drives/current.squashfs',
    agentVersion: '0.1.0',
    ipv6Prefix: 'fd12:3456:789a::/64',
    subnet: '10.66.0.0/16',
    pages: 'host',
  };

  return { host, isPresent: () => true, isGone: () => false };
}

test.each([
  ['vmm', { vmm: 'vz' }, 'vz', 'firecracker'],
  ['arch', { arch: 'arm64' }, 'arm64', 'x86_64'],
  ['vmmVersion', { vmmVersion: 'v1.16.0' }, 'v1.16.0', 'v1.17.0'],
  ['formatVersion', { formatVersion: 'v11.0.0' }, 'v11.0.0', 'v12.0.0'],
  ['hostBuild', { hostBuild: '6.11.0' }, '6.11.0', '6.12.0'],
  ['cpuTemplate', { cpuTemplate: 'T2' }, 'T2', 'none'],
  ['cpu', { cpu: { model: 'Intel Xeon', flags: 'a'.repeat(64) } }, 'Intel Xeon', 'AMD EPYC'],
  ['cpu', { cpu: { model: '', flags: 'a'.repeat(64) } }, '', 'AMD EPYC'],
  [
    'cpu',
    { cpu: { model: 'AMD EPYC', flags: 'b'.repeat(64) } },
    'AMD EPYC flags bbbbbbbbbbbb',
    'AMD EPYC flags aaaaaaaaaaaa',
  ],
  [
    'cpu',
    { cpu: { model: 'AMD EPYC', flags: '' } },
    'AMD EPYC flags',
    'AMD EPYC flags aaaaaaaaaaaa',
  ],
  [
    'cpu',
    { cpu: { model: null, flags: 'b'.repeat(64) } },
    'flags bbbbbbbbbbbb',
    'AMD EPYC flags aaaaaaaaaaaa',
  ],
  [
    'cpu',
    { cpu: { model: 'AMD EPYC', flags: `${'a'.repeat(12)}${'b'.repeat(52)}` } },
    `AMD EPYC flags ${'a'.repeat(12)}${'b'.repeat(52)}`,
    `AMD EPYC flags ${'a'.repeat(64)}`,
  ],
  ['systemDrivePath', { systemDrivePath: null }, '', '/data/system/drives/current.squashfs'],
  ['ipv6Prefix', { ipv6Prefix: '' }, '', 'fd12:3456:789a::/64'],
  ['ipv6Prefix', { ipv6Prefix: 'fd00:1::/64' }, 'fd00:1::/64', 'fd12:3456:789a::/64'],
  ['subnet', { subnet: '10.77.0.0/16' }, '10.77.0.0/16', '10.66.0.0/16'],
  ['subnet', { subnet: '' }, '', '10.66.0.0/16'],
] as const)('#findIncompatibility finds the %s changed', (part, change, was, now) => {
  const ctx = setupTest();

  expect(findIncompatibility({ ...ctx.host, ...change }, ctx.host, ctx.isPresent)).toStrictEqual({
    code: 'incompatible',
    part,
    was,
    now,
  });
});

test('#findIncompatibility finds a prefix on a host with IPv6 off', () => {
  const ctx = setupTest();

  expect(
    findIncompatibility(ctx.host, { ...ctx.host, ipv6Prefix: null }, ctx.isPresent),
  ).toStrictEqual({
    code: 'incompatible',
    part: 'ipv6Prefix',
    was: 'fd12:3456:789a::/64',
    now: 'off',
  });
});

test.each([
  ['a memory from a guest in a namespace', { subnet: null }, {}],
  ['a host that runs guests in namespaces', {}, { subnet: null }],
] as const)('#findIncompatibility finds no subnet change for %s', (_name, memory, host) => {
  const ctx = setupTest();

  expect(
    findIncompatibility(
      { ...ctx.host, ...memory },
      { ...ctx.host, subnet: '10.77.0.0/16', ...host },
      ctx.isPresent,
    ),
  ).toBeNull();
});

test('#findIncompatibility finds the system drive once the drive at its path is gone', () => {
  const ctx = setupTest();
  const memory = { ...ctx.host, systemDrive: 'o'.repeat(64), systemDrivePath: '/gone' };

  expect(findIncompatibility(memory, ctx.host, ctx.isGone)).toStrictEqual({
    code: 'incompatible',
    part: 'systemDrive',
    was: 'o'.repeat(64),
    now: 'd'.repeat(64),
  });
});

test.each([
  ['the same identity', {}],
  ['another guest kernel', { guestKernel: 'o'.repeat(64) }],
  ['another system drive that still exists', { systemDrive: 'o'.repeat(64) }],
  ['another agent version', { agentVersion: '0.0.1' }],
  ['another page mode', { pages: 'huge' }],
  ['no recorded CPU', { cpu: { model: null, flags: null } }],
  ['no recorded IPv6 prefix', { ipv6Prefix: null }],
] as const)('#findIncompatibility finds nothing for %s', (_label, change) => {
  const ctx = setupTest();

  expect(findIncompatibility({ ...ctx.host, ...change }, ctx.host, ctx.isPresent)).toBeNull();
});
