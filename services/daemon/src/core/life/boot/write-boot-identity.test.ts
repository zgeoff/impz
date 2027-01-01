import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildMockImpRecord } from '../../../test-utils/imps/build-mock-imp-record';
import { buildImpPaths } from '../../../vm/storage/build-imp-paths';
import { createTurns } from '../../turns/create-turns';
import type { BootIdentity } from './boot-identity-schema';
import { updateBootIdentity } from './write-boot-identity';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-boot-identity-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const imp = buildMockImpRecord();
  const paths = buildImpPaths(directory, imp.id);
  const turns = createTurns(() => {});

  mkdirSync(dirname(paths.vmIdentity), { recursive: true });

  const updateIdentity = (change: (booted: BootIdentity) => BootIdentity | null) =>
    turns.withImp(imp.id, () =>
      turns.withRecord(imp, (held) => updateBootIdentity(held, paths, change)),
    );

  return { paths, updateIdentity };
}

test('#updateBootIdentity changes one field of the file an impd of v9.0.0-rc.16 wrote, and keeps the rest', async () => {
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
    fallback: {
      reason: { code: 'incompatible', part: 'cpu', was: 'A', now: 'B' },
      atMs: 1000,
      isMemoryKept: true,
    },
  };

  writeFileSync(ctx.paths.vmIdentity, JSON.stringify(stored));

  await ctx.updateIdentity((booted) => ({ ...booted, bootReason: null }));

  expect(JSON.parse(readFileSync(ctx.paths.vmIdentity, 'utf8'))).toStrictEqual({
    ...stored,
    bootReason: null,
  });
});

test('#updateBootIdentity writes no file for an imp that has none', async () => {
  const ctx = await setupTest();

  await ctx.updateIdentity((booted) => booted);

  expect(existsSync(ctx.paths.vmIdentity)).toBe(false);
});
