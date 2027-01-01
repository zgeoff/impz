import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildImpPaths } from '../../../vm/storage/build-imp-paths';
import { readBootIdentity } from './read-boot-identity';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-boot-identity-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { paths: buildImpPaths(directory, 'imp-1') };
}

test('it reads the identity in the file that an impd of v9.0.0-rc.16 wrote', async () => {
  const ctx = await setupTest();

  const stored = {
    arch: 'x86_64',
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.8.0',
    guestKernel: 'kernel-1',
    systemDrive: 'drive-1',
    systemDrivePath: '/var/lib/imp/system/drives/drive-1.squashfs',
    agentVersion: '1.0.0',
    bootReason: 'cpuModel changed (A → B)',
    ipv6Prefix: null,
    subnet: '10.0.0.0/16',
    cpuModel: 'Test CPU',
    cpuFlags: 'test-flags',
    hugePages: '2M',
  };

  // that impd also kept the refusal of the wake before the boot, which nothing reads
  const fallback = {
    reason: { code: 'incompatible', part: 'cpu', was: 'A', now: 'B' },
    atMs: 1000,
    isMemoryKept: true,
  };

  mkdirSync(dirname(ctx.paths.vmIdentity), { recursive: true });
  writeFileSync(ctx.paths.vmIdentity, JSON.stringify({ ...stored, fallback }));

  const identity: unknown = await readBootIdentity(ctx.paths);

  expect(identity).toStrictEqual(stored);
});

test('it reads null for an imp with no file', async () => {
  const ctx = await setupTest();
  const identity = await readBootIdentity(ctx.paths);

  expect(identity).toBeNull();
});
