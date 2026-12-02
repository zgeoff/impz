import { expect, test } from 'bun:test';
import type { SnapshotIdentity } from './snapshot-meta';
import { toMemoryIdentity } from './to-memory-identity';

function setupTest() {
  const beforeChange: SnapshotIdentity = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.12.0',
    guestKernel: 'kernel-hash',
    systemDrive: 'drive-hash',
  };

  return { beforeChange };
}

test('#toMemoryIdentity maps each stored name to its memory identity name', () => {
  const ctx = setupTest();

  expect(
    toMemoryIdentity({
      ...ctx.beforeChange,
      arch: 'arm64',
      systemDrivePath: '/data/drive.squashfs',
      agentVersion: '0.4.0',
      ipv6Prefix: 'fd00:1::/64',
      cpuModel: 'AMD EPYC',
      cpuFlags: 'flags-hash',
      hugePages: '2M',
    }),
  ).toStrictEqual({
    vmm: 'firecracker',
    arch: 'arm64',
    vmmVersion: 'v1.17.0',
    formatVersion: 'v12.0.0',
    hostBuild: '6.12.0',
    cpuTemplate: 'none',
    cpu: { model: 'AMD EPYC', flags: 'flags-hash' },
    guestKernel: 'kernel-hash',
    systemDrive: 'drive-hash',
    systemDrivePath: '/data/drive.squashfs',
    agentVersion: '0.4.0',
    ipv6Prefix: 'fd00:1::/64',
    pages: 'huge',
  });
});

test('#toMemoryIdentity reads a file from before the memory identity as Firecracker on x86_64 with no template', () => {
  const ctx = setupTest();

  expect(toMemoryIdentity(ctx.beforeChange)).toStrictEqual({
    vmm: 'firecracker',
    arch: 'x86_64',
    vmmVersion: 'v1.17.0',
    formatVersion: 'v12.0.0',
    hostBuild: '6.12.0',
    cpuTemplate: 'none',
    cpu: { model: '', flags: '' },
    guestKernel: 'kernel-hash',
    systemDrive: 'drive-hash',
    systemDrivePath: '',
    agentVersion: 'unknown',
    ipv6Prefix: '',
    pages: 'host',
  });
});

test.each([
  ['None', 'host'],
  ['2M', 'huge'],
  ['Transparent', 'transparent'],
] as const)('#toMemoryIdentity maps the %s huge pages to %s pages', (hugePages, pages) => {
  const ctx = setupTest();

  expect(toMemoryIdentity({ ...ctx.beforeChange, hugePages }).pages).toBe(pages);
});
