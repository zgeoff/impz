import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BootIdentity } from '../../core/life/saved-memory/boot-identity-schema';
import type { SnapshotMeta } from '../../core/life/saved-memory/snapshot-meta';
import { writeVmIdentity } from '../../vm/sleep/vm-identity';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { readBootStatus } from './boot-status';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-boot-status-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildImpPaths(directory, 'imp-a');

  mkdirSync(paths.directory, { recursive: true });

  const systemDrivePath = join(directory, 'system-drive.squashfs');

  return { paths, systemDrivePath };
}

test('#readBootStatus says a sleeping imp with no snapshot boots cold', async () => {
  const ctx = setupTest();

  const status = await readBootStatus(
    { state: 'sleeping' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    null,
  );

  expect(status).toStrictEqual({ coldBootReason: 'no snapshot it can load' });
});

test('#readBootStatus says a sleeping imp boots cold on a newer firecracker, and why', async () => {
  const ctx = setupTest();

  const meta: SnapshotMeta = {
    firecrackerVersion: 'v1.16.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'kernel-1',
    systemDrive: 'drive-1',
    systemDrivePath: ctx.systemDrivePath,
    createdAt: 1000,
    memoryMib: 2048,
    ramMib: 300,
  };

  const status = await readBootStatus(
    { state: 'sleeping' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    meta,
  );

  expect(status).toStrictEqual({
    coldBootReason: 'firecrackerVersion changed (v1.16.0 → v1.17.0)',
  });
});

test('#readBootStatus lists the parts a sleeping imp whose snapshot still loads predates', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.systemDrivePath, 'drive');

  const meta: SnapshotMeta = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'kernel-0',
    systemDrive: 'drive-0',
    systemDrivePath: ctx.systemDrivePath,
    createdAt: 1000,
    memoryMib: 2048,
    ramMib: 300,
  };

  const status = await readBootStatus(
    { state: 'sleeping' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    meta,
  );

  expect(status).toStrictEqual({ outdated: ['kernel', 'agent'] });
});

test('#readBootStatus says nothing of a sleeping imp whose snapshot matches the host', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.systemDrivePath, 'drive');

  const meta: SnapshotMeta = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'kernel-1',
    systemDrive: 'drive-1',
    systemDrivePath: ctx.systemDrivePath,
    createdAt: 1000,
    memoryMib: 2048,
    ramMib: 300,
  };

  const status = await readBootStatus(
    { state: 'sleeping' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    meta,
  );

  expect(status).toStrictEqual({});
});

test('#readBootStatus says a running imp booted without a recorded identity is outdated by impd', async () => {
  const ctx = setupTest();

  const status = await readBootStatus(
    { state: 'running' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    null,
  );

  expect(status).toStrictEqual({ outdated: ['impd'] });
});

test('#readBootStatus keeps the reason a running imp last booted cold', async () => {
  const ctx = setupTest();

  const booted: BootIdentity = {
    arch: 'x86_64',
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'kernel-1',
    systemDrive: 'drive-1',
    systemDrivePath: ctx.systemDrivePath,
    agentVersion: '0.15.0',
    bootReason: 'no snapshot it can load',
  };

  writeVmIdentity(ctx.paths, booted);

  const status = await readBootStatus(
    { state: 'running' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    null,
  );

  expect(status).toStrictEqual({ coldBootReason: 'no snapshot it can load' });
});

test('#readBootStatus lists the parts a running imp booted before the host had them', async () => {
  const ctx = setupTest();

  const booted: BootIdentity = {
    arch: 'x86_64',
    firecrackerVersion: 'v1.16.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'kernel-1',
    systemDrive: 'drive-1',
    systemDrivePath: ctx.systemDrivePath,
    agentVersion: '0.15.0',
    bootReason: null,
  };

  writeVmIdentity(ctx.paths, booted);

  const status = await readBootStatus(
    { state: 'running' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    null,
  );

  expect(status).toStrictEqual({ outdated: ['firecracker'] });
});

test('#readBootStatus says a running imp booted without the host IPv6 prefix is outdated by ipv6', async () => {
  const ctx = setupTest();

  const booted: BootIdentity = {
    arch: 'x86_64',
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'kernel-1',
    systemDrive: 'drive-1',
    systemDrivePath: ctx.systemDrivePath,
    agentVersion: '0.15.0',
    bootReason: null,
    ipv6Prefix: null,
  };

  writeVmIdentity(ctx.paths, booted);

  const status = await readBootStatus(
    { state: 'running' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      ipv6Prefix: '2001:db8:a::/64',
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    null,
  );

  expect(status).toStrictEqual({ outdated: ['ipv6'] });
});

test('#readBootStatus says nothing of a stopped imp, even with a snapshot on disk', async () => {
  const ctx = setupTest();

  const meta: SnapshotMeta = {
    firecrackerVersion: 'v1.16.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.1.0',
    guestKernel: 'kernel-1',
    systemDrive: 'drive-1',
    systemDrivePath: ctx.systemDrivePath,
    createdAt: 1000,
    memoryMib: 2048,
    ramMib: 300,
  };

  const status = await readBootStatus(
    { state: 'stopped' },
    ctx.paths,
    {
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.1.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: ctx.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
    },
    meta,
  );

  expect(status).toStrictEqual({});
});
