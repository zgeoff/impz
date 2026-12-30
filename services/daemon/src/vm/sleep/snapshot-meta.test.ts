import { expect, expectTypeOf, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from '@bufbuild/protobuf';
import { ServicesListSchema } from '@impz/agent-protocol';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildImpPaths } from '../storage/build-imp-paths';
import { SnapshotMetaSchema, buildSnapshotIdentity, writeSnapshotMeta } from './snapshot-meta';
import type { encodeSnapshotMeta } from './snapshot-meta';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-snapshot-meta-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildImpPaths(directory, 'imp1');

  mkdirSync(paths.snapshotDir, { recursive: true });

  return { directoryPath: directory, paths };
}

test('#encodeSnapshotMeta types feature contributions separately from lifecycle fields', () => {
  expectTypeOf<{ pluggedMib: number }>().not.toExtend<
    NonNullable<Parameters<typeof encodeSnapshotMeta>[1]>
  >();

  expectTypeOf<{ services: { services: []; image_user: string } }>().toExtend<
    NonNullable<Parameters<typeof encodeSnapshotMeta>[1]>
  >();
});

test('#buildSnapshotIdentity records the identity a VM booted with, without its boot reason', () => {
  const host = buildMockHostIdentity();
  const vm = { ...host, agentVersion: '0.1.0', bootReason: 'wake failed' };

  expect(buildSnapshotIdentity(vm, host)).toStrictEqual({ ...host, agentVersion: '0.1.0' });
});

test('#buildSnapshotIdentity records for a VM with no identity one that boots cold', () => {
  const host = buildMockHostIdentity();
  const identity = buildSnapshotIdentity(null, host);

  expect(identity).toStrictEqual({
    arch: host.arch,
    firecrackerVersion: host.firecrackerVersion,
    snapshotVersion: host.snapshotVersion,
    hostKernel: host.hostKernel,
    guestKernel: 'unknown',
    systemDrive: 'unknown',
  });
});

test('#SnapshotMetaSchema parses the meta of an older impd', () => {
  const meta = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.6.87',
    guestKernel: '1b2c3d',
    systemDrive: '4e5f6a',
    createdAt: 1,
    memoryMib: 512,
    ramMib: 60,
  };

  expect(SnapshotMetaSchema.parse(meta)).toStrictEqual(meta);
});

test('#SnapshotMetaSchema parses the meta of a newer impd without its unknown fields', () => {
  const meta = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.6.87',
    guestKernel: '1b2c3d',
    systemDrive: '4e5f6a',
    createdAt: 1,
    memoryMib: 512,
    ramMib: 60,
  };

  expect(SnapshotMetaSchema.parse({ ...meta, futureField: true })).toStrictEqual(meta);
});

test.each(['None', '2M', 'Transparent'] as const)(
  '#SnapshotMetaSchema parses a snapshot recorded on %s pages',
  (hugePages) => {
    const meta = {
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.6.87',
      guestKernel: '1b2c3d',
      systemDrive: '4e5f6a',
      createdAt: 1,
      memoryMib: 512,
      ramMib: 60,
      hugePages,
    };

    expect(SnapshotMetaSchema.parse(meta)).toStrictEqual(meta);
  },
);

test('#writeSnapshotMeta replaces a planted symlink and leaves its target untouched', () => {
  const ctx = setupTest();
  const outside = join(ctx.directoryPath, 'outside');

  const meta = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.6.87',
    guestKernel: '1b2c3d',
    systemDrive: '4e5f6a',
    createdAt: 1,
    memoryMib: 512,
    ramMib: 60,
  };

  writeFileSync(outside, 'untouched');
  symlinkSync(outside, ctx.paths.snapshotMeta);
  writeSnapshotMeta(ctx.paths, meta);

  const written = SnapshotMetaSchema.parse(
    JSON.parse(readFileSync(ctx.paths.snapshotMeta, 'utf8')),
  );

  expect({ target: readFileSync(outside, 'utf8'), written }).toStrictEqual({
    target: 'untouched',
    written: meta,
  });
});

test('#writeSnapshotMeta records service environment keys without values', () => {
  const ctx = setupTest();

  const services = create(ServicesListSchema, {
    services: [{ name: 'web', def: { env: ['MODE=local=value', 'EMPTY=', 'BARE'] } }],
  });

  writeSnapshotMeta(ctx.paths, {
    ...buildMockHostIdentity(),
    createdAt: 1,
    memoryMib: 512,
    ramMib: 60,
    services,
  });

  const stored = readFileSync(ctx.paths.snapshotMeta, 'utf8');
  const parsed = SnapshotMetaSchema.parse(JSON.parse(stored));

  expect(stored).not.toContain('local=value');
  expect(parsed.services?.services?.[0]?.def?.env).toStrictEqual(['MODE', 'EMPTY', 'BARE']);
});
