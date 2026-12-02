import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { buildImpPaths } from '../storage/build-imp-paths';
import { readSnapshotMeta } from './snapshot-meta';
import type { SnapshotIdentity } from './snapshot-meta';
import { toMemoryIdentity } from './to-memory-identity';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-memory-identity-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildImpPaths(directory, 'imp1');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.vmstate, '');
  writeFileSync(paths.memFile, '');

  const beforeChange: SnapshotIdentity = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.12.0',
    guestKernel: 'kernel-hash',
    systemDrive: 'drive-hash',
  };

  // a file as the impd before the memory identity wrote it, with none of the later fields
  const writeFileBeforeChange = () => {
    writeFileSync(
      paths.snapshotMeta,
      JSON.stringify({
        firecrackerVersion: 'v1.17.0',
        snapshotVersion: 'v12.0.0',
        hostKernel: '6.12.0',
        guestKernel: 'kernel-hash',
        systemDrive: 'drive-hash',
      }),
    );
  };

  return { beforeChange, paths, writeFileBeforeChange };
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

  ctx.writeFileBeforeChange();

  const meta = readSnapshotMeta(ctx.paths);

  invariant(meta);

  expect(toMemoryIdentity(meta)).toStrictEqual({
    vmm: 'firecracker',
    arch: 'x86_64',
    vmmVersion: 'v1.17.0',
    formatVersion: 'v12.0.0',
    hostBuild: '6.12.0',
    cpuTemplate: 'none',
    cpu: { model: null, flags: null },
    guestKernel: 'kernel-hash',
    systemDrive: 'drive-hash',
    systemDrivePath: null,
    agentVersion: 'unknown',
    ipv6Prefix: null,
    pages: 'host',
  });
});

test('#toMemoryIdentity keeps a recorded empty CPU model, CPU flags and IPv6 prefix as recorded', () => {
  const ctx = setupTest();

  const identity = toMemoryIdentity({
    ...ctx.beforeChange,
    cpuModel: '',
    cpuFlags: '',
    ipv6Prefix: '',
  });

  expect({ cpu: identity.cpu, ipv6Prefix: identity.ipv6Prefix }).toStrictEqual({
    cpu: { model: '', flags: '' },
    ipv6Prefix: '',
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
