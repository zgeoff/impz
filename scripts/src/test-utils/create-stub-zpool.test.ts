import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { waitFor } from '@zgeoff/testing';
import { readStubCalls } from '@zgeoff/testing/bin';
import { createStubZpool } from './create-stub-zpool';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(stack.disposeAsync.bind(stack));

  const directory = mkdtempSync(join(tmpdir(), 'imp-stub-zpool-'));

  stack.defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const startHeld = (args: string[], release: string) => {
    const child = Bun.spawn([join(directory, 'zpool'), ...args]);

    // Killing the wrapper alone leaves its shell waiting for this file.
    stack.defer(async () => {
      writeFileSync(release, '');

      await child.exited;
    });

    return child;
  };

  return { directoryPath: directory, startHeld };
}

test('it lists no pool before a create', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode).toBe(1);
});

test('it lists a created pool', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  Bun.spawnSync([
    join(ctx.directoryPath, 'zpool'),
    'create',
    '-O',
    'atime=off',
    'tank',
    '/work/pool.img',
  ]);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode).toBe(0);
});

test('it shows the vdev of a created pool in status -P', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  Bun.spawnSync([
    join(ctx.directoryPath, 'zpool'),
    'create',
    '-O',
    'atime=off',
    'tank',
    '/work/pool.img',
  ]);

  const result = Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'status', '-P', 'tank']);

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: '  pool: tank\n\t  /work/pool.img  ONLINE  0 0 0\n',
  });
});

test('it shows every pool in status -P with no pool named', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/a.img']);
  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'bench', '/work/b.img']);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'status', '-P']).stdout.toString()).toBe(
    '  pool: tank\n\t  /work/a.img  ONLINE  0 0 0\n  pool: bench\n\t  /work/b.img  ONLINE  0 0 0\n',
  );
});

test('it forgets a destroyed pool', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);
  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'destroy', '-f', 'tank']);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode).toBe(1);
});

test('it fails a create when told to', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath, { create: 'fails' });

  const result = Bun.spawnSync([
    join(ctx.directoryPath, 'zpool'),
    'create',
    'tank',
    '/work/pool.img',
  ]);

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'pool already exists\n',
  });
});

test('it makes no pool when a create fails', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath, { create: 'fails' });

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode).toBe(1);
});

test('it makes no pool while create is held, then creates it on release', async () => {
  const ctx = setupTest();
  const startedMarker = join(ctx.directoryPath, 'started');
  const release = join(ctx.directoryPath, 'release');

  createStubZpool(ctx.directoryPath, { create: { startedMarker, release } });

  const create = ctx.startHeld(['create', 'tank', '/work/pool.img'], release);

  await waitFor(() => readFileSync(startedMarker), { timeoutMs: 10_000 });

  const heldList = Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode;
  const heldExit = create.exitCode;

  writeFileSync(release, '');

  const exitCode = await create.exited;

  const listed = Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode;

  expect({ heldList, heldExit, exitCode, listed }).toStrictEqual({
    heldList: 1,
    heldExit: null,
    exitCode: 0,
    listed: 0,
  });
});

test('it keeps the pool of a held destroy until the release, then destroys it', async () => {
  const ctx = setupTest();
  const startedMarker = join(ctx.directoryPath, 'started');
  const release = join(ctx.directoryPath, 'release');

  createStubZpool(ctx.directoryPath, { destroy: { startedMarker, release } });

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);

  const destroy = ctx.startHeld(['destroy', '-f', 'tank'], release);

  await waitFor(() => readFileSync(startedMarker), { timeoutMs: 10_000 });

  const heldList = Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode;
  const heldExit = destroy.exitCode;

  writeFileSync(release, '');

  const exitCode = await destroy.exited;

  const listed = Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode;

  expect({ heldList, heldExit, exitCode, listed }).toStrictEqual({
    heldList: 0,
    heldExit: null,
    exitCode: 0,
    listed: 1,
  });
});

test.each([
  ['fails', 1],
  ['busy', 1],
  ['ignored', 0],
] as const)('it answers a destroy that is %s with exit code %d', (destroy, exitCode) => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath, { destroy });

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'destroy', '-f', 'tank']).exitCode).toBe(
    exitCode,
  );
});

test('it says the pool is busy when a busy destroy fails', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath, { destroy: 'busy' });

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);

  expect(
    Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'destroy', '-f', 'tank']).stderr.toString(),
  ).toBe("cannot destroy 'tank': pool is busy\n");
});

test.each([['fails'], ['busy'], ['ignored']] as const)(
  'it keeps the pool when a destroy is %s',
  (destroy) => {
    const ctx = setupTest();

    createStubZpool(ctx.directoryPath, { destroy });

    Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);
    Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'destroy', '-f', 'tank']);

    expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode).toBe(0);
  },
);

test('it logs each call to the shared stub log', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('zpool list tank\n');
});

test('it names every pool in list -H -o name', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work dir/a.img']);
  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'bench', '/work dir/b.img']);

  const result = Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', '-H', '-o', 'name']);

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: 'tank\nbench\n',
  });
});

test('it keeps a vdev path with spaces whole in status -P', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work dir/pool.img']);

  expect(
    Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'status', '-P', 'tank']).stdout.toString(),
  ).toBe('  pool: tank\n\t  /work dir/pool.img  ONLINE  0 0 0\n');
});

test('it fails status for a pool that is not there', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'status', '-P', 'tank']).exitCode).toBe(
    1,
  );
});

test('it fails list -H once a pool exists, when told to', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath, { queries: 'fail' });

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);

  expect(
    Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', '-H', '-o', 'name']).exitCode,
  ).toBe(1);
});

test('it fails status once a pool exists, when told to', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath, { queries: 'fail' });

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'status', '-P']).exitCode).toBe(1);
});

test('it still answers list for a named pool when queries fail', () => {
  const ctx = setupTest();

  createStubZpool(ctx.directoryPath, { queries: 'fail' });

  Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'create', 'tank', '/work/pool.img']);

  expect(Bun.spawnSync([join(ctx.directoryPath, 'zpool'), 'list', 'tank']).exitCode).toBe(0);
});
