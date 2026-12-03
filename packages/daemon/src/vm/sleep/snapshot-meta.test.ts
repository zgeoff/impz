import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildImpPaths } from '../storage/build-imp-paths';
import {
  buildSnapshotIdentity,
  probeSnapshot,
  readLoadingMeta,
  readSnapshotMeta,
  removeSnapshot,
  removeSnapshotMeta,
  resetSnapshotLoading,
  setSnapshotLoading,
  writeSnapshotMeta,
} from './snapshot-meta';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-snapshot-meta-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildImpPaths(directory, 'imp1');

  mkdirSync(paths.snapshotDir, { recursive: true });

  return { directoryPath: directory, paths };
}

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

test('#readSnapshotMeta reads the meta of an older impd', () => {
  const ctx = setupTest();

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

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  writeFileSync(ctx.paths.snapshotMeta, JSON.stringify(meta));

  expect(readSnapshotMeta(ctx.paths)).toStrictEqual(meta);
});

test('#readSnapshotMeta reads the meta of a newer impd without its unknown fields', () => {
  const ctx = setupTest();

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

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  writeFileSync(ctx.paths.snapshotMeta, JSON.stringify({ ...meta, futureField: true }));

  expect(readSnapshotMeta(ctx.paths)).toStrictEqual(meta);
});

test.each(['None', '2M', 'Transparent'] as const)(
  '#readSnapshotMeta reads a snapshot recorded on %s pages',
  (hugePages) => {
    const ctx = setupTest();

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

    writeFileSync(ctx.paths.vmstate, 'vmstate');
    writeFileSync(ctx.paths.memFile, 'mem');
    writeFileSync(ctx.paths.snapshotMeta, JSON.stringify(meta));

    expect(readSnapshotMeta(ctx.paths)).toStrictEqual(meta);
  },
);

test('#readSnapshotMeta reads no snapshot without its memory file', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.vmstate, 'vmstate');

  writeFileSync(
    ctx.paths.snapshotMeta,
    JSON.stringify({
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.6.87',
      guestKernel: '1b2c3d',
      systemDrive: '4e5f6a',
      createdAt: 1,
      memoryMib: 512,
      ramMib: 60,
    }),
  );

  expect(readSnapshotMeta(ctx.paths)).toBeNull();
});

test('#readSnapshotMeta reads a planted symlink as meta.json as no snapshot', () => {
  const ctx = setupTest();
  const outside = join(ctx.directoryPath, 'outside');

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');

  writeFileSync(
    outside,
    JSON.stringify({
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.6.87',
      guestKernel: '1b2c3d',
      systemDrive: '4e5f6a',
      createdAt: 1,
      memoryMib: 512,
      ramMib: 60,
    }),
  );

  symlinkSync(outside, ctx.paths.snapshotMeta);

  expect(readSnapshotMeta(ctx.paths)).toBeNull();
});

test('#readSnapshotMeta reads a planted FIFO as meta.json as no snapshot without blocking', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');

  const mkfifo = Bun.spawnSync(['mkfifo', ctx.paths.snapshotMeta]);

  expect(mkfifo.exitCode).toBe(0);
  expect(readSnapshotMeta(ctx.paths)).toBeNull();
});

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

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  writeFileSync(outside, 'untouched');
  symlinkSync(outside, ctx.paths.snapshotMeta);
  writeSnapshotMeta(ctx.paths, meta);

  expect(readFileSync(outside, 'utf8')).toBe('untouched');
  expect(readSnapshotMeta(ctx.paths)).toStrictEqual(meta);
});

test('#probeSnapshot finds a complete snapshot', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');

  writeSnapshotMeta(ctx.paths, {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: '6.6.87',
    guestKernel: '1b2c3d',
    systemDrive: '4e5f6a',
    createdAt: 1,
    memoryMib: 512,
    ramMib: 60,
  });

  expect(probeSnapshot(ctx.paths)).toBeTrue();
});

test('#probeSnapshot finds no snapshot without its meta', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');

  expect(probeSnapshot(ctx.paths)).toBeFalse();
});

test('#setSnapshotLoading takes the meta away while a wake loads it', () => {
  const ctx = setupTest();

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

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  writeSnapshotMeta(ctx.paths, meta);
  setSnapshotLoading(ctx.paths);

  expect(readSnapshotMeta(ctx.paths)).toBeNull();
  expect(readLoadingMeta(ctx.paths)).toStrictEqual(meta);
});

test('#resetSnapshotLoading gives the meta of a load that never started the guest back', () => {
  const ctx = setupTest();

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

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  writeSnapshotMeta(ctx.paths, meta);
  setSnapshotLoading(ctx.paths);
  resetSnapshotLoading(ctx.paths);

  expect(readSnapshotMeta(ctx.paths)).toStrictEqual(meta);
  expect(readLoadingMeta(ctx.paths)).toBeNull();
});

test('#readLoadingMeta reads no meta when no load is under way', () => {
  const ctx = setupTest();

  expect(readLoadingMeta(ctx.paths)).toBeNull();
});

test('#removeSnapshotMeta drops the meta and the meta of a load under way', () => {
  const ctx = setupTest();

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

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  writeSnapshotMeta(ctx.paths, meta);
  setSnapshotLoading(ctx.paths);
  writeSnapshotMeta(ctx.paths, meta);
  removeSnapshotMeta(ctx.paths);

  expect(readSnapshotMeta(ctx.paths)).toBeNull();
  expect(readLoadingMeta(ctx.paths)).toBeNull();
});

test('#removeSnapshotMeta keeps the memory and the state files', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  removeSnapshotMeta(ctx.paths);

  expect(readFileSync(ctx.paths.vmstate, 'utf8')).toBe('vmstate');
  expect(readFileSync(ctx.paths.memFile, 'utf8')).toBe('mem');
});

test('#removeSnapshot removes the whole snapshot dir', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.vmstate, 'vmstate');
  writeFileSync(ctx.paths.memFile, 'mem');
  removeSnapshot(ctx.paths);

  expect(existsSync(ctx.paths.snapshotDir)).toBeFalse();
});

test('#removeSnapshot never touches the disk of the imp', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.disk, 'disk');
  writeFileSync(ctx.paths.vmstate, 'vmstate');
  removeSnapshot(ctx.paths);

  expect(readFileSync(ctx.paths.disk, 'utf8')).toBe('disk');
});
