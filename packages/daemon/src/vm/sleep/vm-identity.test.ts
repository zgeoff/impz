import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildImpPaths } from '../storage/build-imp-paths';
import {
  collectOutdatedParts,
  readHostIdentity,
  readVmIdentity,
  writeVmIdentity,
} from './vm-identity';
import type { SpawnVersionProbeStandIn } from './vm-identity';

test('it finds nothing outdated in a VM booted as the host boots now', () => {
  const host = buildMockHostIdentity();

  expect(collectOutdatedParts(host, host)).toStrictEqual([]);
});

test('it names each part the host has a newer one of', () => {
  const host = buildMockHostIdentity();

  expect(
    collectOutdatedParts(
      { firecrackerVersion: 'v0.0.1', guestKernel: 'old', systemDrive: 'old' },
      host,
    ),
  ).toStrictEqual(['firecracker', 'kernel', 'agent']);
});

test.each([
  ['no prefix', null],
  ['a prefix left out by an older impd', undefined],
])('it names ipv6 for a VM with %s on a host with IPv6', (_label, ipv6Prefix) => {
  const host = buildMockHostIdentity({ ipv6Prefix: 'fd12:3456:789a::/64' });

  expect(collectOutdatedParts({ ...host, ipv6Prefix }, host)).toStrictEqual(['ipv6']);
});

test('it names no ipv6 when the host has IPv6 off', () => {
  const host = buildMockHostIdentity({ ipv6Prefix: null });

  expect(collectOutdatedParts(host, host)).toStrictEqual([]);
});

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-vm-identity-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { paths: buildImpPaths(directory, 'imp-1') };
}

test('#readVmIdentity reads an identity written before guest architectures as x86_64', async () => {
  const ctx = await setupTest();

  mkdirSync(dirname(ctx.paths.vmIdentity), { recursive: true });

  writeFileSync(
    ctx.paths.vmIdentity,
    JSON.stringify({
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.8.0',
      guestKernel: 'kernel-1',
      systemDrive: 'drive-1',
      systemDrivePath: '/var/lib/imp/system/drives/drive-1.squashfs',
      agentVersion: '1.0.0',
      bootReason: null,
    }),
  );

  expect(readVmIdentity(ctx.paths)?.arch).toBe('x86_64');
});

test('#readVmIdentity reads back the architecture a VM was booted on', async () => {
  const ctx = await setupTest();

  mkdirSync(dirname(ctx.paths.vmIdentity), { recursive: true });

  writeVmIdentity(ctx.paths, {
    ...buildMockHostIdentity({ arch: 'arm64' }),
    agentVersion: '1.0.0',
    bootReason: null,
  });

  expect(readVmIdentity(ctx.paths)?.arch).toBe('arm64');
});

test('#readHostIdentity asks the firecracker binary for its versions through the spawn it is given', () => {
  const calls: string[][] = [];

  // a firecracker that prints a version
  const spawnSync: SpawnVersionProbeStandIn = (argv) => {
    calls.push(argv);

    return { stdout: Buffer.from('Firecracker v1.2.3\n') };
  };

  const host = buildMockHostIdentity();

  const identity = readHostIdentity(spawnSync, '/opt/firecracker', {
    arch: host.arch,
    kernelPath: '/data/system/vmlinux',
    systemDrivePath: '/data/system/drive',
    info: {
      guestKernel: { version: '6.1.188', sha256: 'a'.repeat(64) },
      systemDrive: { sha256: 'b'.repeat(64) },
    },
  });

  expect({
    calls,
    firecrackerVersion: identity.firecrackerVersion,
    snapshotVersion: identity.snapshotVersion,
  }).toStrictEqual({
    calls: [
      ['/opt/firecracker', '--version'],
      ['/opt/firecracker', '--snapshot-version'],
    ],
    firecrackerVersion: 'v1.2.3',
    snapshotVersion: 'v1.2.3',
  });
});
