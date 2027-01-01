import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubRestic } from './build-stub-restic';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'stub-restic-test-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const repoDir = join(directory, 'repo');
  const treeDir = join(directory, 'tree');

  mkdirSync(repoDir);
  mkdirSync(treeDir);

  return { directoryPath: directory, repoDir, treeDir };
}

test('it lists a backup with its time, its dir and impd’s tag before the given ones', async () => {
  const ctx = setupTest();

  const restic = buildStubRestic({
    repoDir: ctx.repoDir,
    now: () => new Date('2026-10-02T00:00:00Z'),
  });

  writeFileSync(join(ctx.treeDir, 'manifest.json'), '{}');

  const summary = await restic.restic.backup(ctx.treeDir, ['run=r1']);
  const snapshots = await restic.restic.listSnapshots();

  expect(summary).toStrictEqual({
    snapshotId: 'snap1',
    filesNew: 0,
    filesChanged: 0,
    filesUnmodified: 0,
    dataAddedBytes: 10,
  });

  expect(snapshots).toStrictEqual([
    {
      id: 'snap1',
      time: new Date('2026-10-02T00:00:00Z'),
      paths: [ctx.treeDir],
      tags: ['imp-backup', 'run=r1'],
    },
  ]);
});

test('it shares the snapshots with another stub over the same repository, oldest first', async () => {
  const ctx = setupTest();

  const first = buildStubRestic({
    repoDir: ctx.repoDir,
    now: () => new Date('2026-10-02T06:00:00Z'),
  });

  const second = buildStubRestic({
    repoDir: ctx.repoDir,
    now: () => new Date('2026-10-02T00:00:00Z'),
  });

  await first.restic.backup(ctx.treeDir, []);
  await second.restic.backup(ctx.treeDir, []);

  const snapshots = await second.restic.listSnapshots();

  expect(snapshots.map((snapshot) => snapshot.id)).toStrictEqual(['snap2', 'snap1']);
});

test('it dumps a file of a snapshot as it was at the backup', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  writeFileSync(join(ctx.treeDir, 'manifest.json'), 'then');

  const summary = await restic.restic.backup(ctx.treeDir, []);

  writeFileSync(join(ctx.treeDir, 'manifest.json'), 'now');

  const text = await restic.restic.dump(summary.snapshotId, join(ctx.treeDir, 'manifest.json'));

  expect(text).toBe('then');
});

test('it restores a snapshot’s dir into the target and records it', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  mkdirSync(join(ctx.treeDir, 'imps', 'i1'), { recursive: true });
  writeFileSync(join(ctx.treeDir, 'imps', 'i1', 'disk.ext4'), 'disk');

  const summary = await restic.restic.backup(ctx.treeDir, []);

  const hooked: string[] = [];

  restic.state.onRestore = (directory) => {
    hooked.push(directory);

    return Promise.resolve();
  };

  await restic.restic.restore(
    summary.snapshotId,
    join(ctx.treeDir, 'imps', 'i1'),
    join(ctx.directoryPath, 'out'),
  );

  expect(readFileSync(join(ctx.directoryPath, 'out', 'disk.ext4'), 'utf8')).toBe('disk');
  expect(restic.restores).toStrictEqual(['imps/i1']);
  expect(hooked).toStrictEqual(['imps/i1']);
});

test('it writes nothing for a restore that is cancelled while it runs', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  const summary = await restic.restic.backup(ctx.treeDir, []);

  const cancel = new AbortController();

  restic.state.onRestore = () => {
    cancel.abort(new Error('cancelled'));

    return Promise.resolve();
  };

  const out = join(ctx.directoryPath, 'out');

  await expect(
    restic.restic.restore(summary.snapshotId, ctx.treeDir, out, cancel.signal),
  ).rejects.toThrow('cancelled');

  expect(existsSync(out)).toBeFalse();
});

test('it rejects a restore of a snapshot that is not there as NOT_FOUND', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  await expect(
    restic.restic.restore('snap9', ctx.treeDir, join(ctx.directoryPath, 'out')),
  ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'backup snap9 not found' });
});

test('it rejects a dump of a snapshot that is not there as NOT_FOUND', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  await expect(
    restic.restic.dump('snap9', join(ctx.treeDir, 'manifest.json')),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'backup snap9 not found',
  });
});

test('it fails a backup when the test sets failBackup, and lists nothing', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  restic.state.failBackup = true;

  await expect(restic.restic.backup(ctx.treeDir, [])).rejects.toThrow(
    'Fatal: unable to save snapshot: bucket full',
  );

  const snapshots = await restic.restic.listSnapshots();

  expect(snapshots).toStrictEqual([]);
});

test('it fails a check when the test sets failCheck', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  restic.state.failCheck = true;

  await expect(restic.restic.check('1/5')).rejects.toThrow(
    'Fatal: pack 9f2c: ciphertext verification failed',
  );
});

test.each([{ command: 'backup' }, { command: 'check' }] as const)(
  'it ends a $command that is cancelled while the test holds it',
  async (row) => {
    const ctx = setupTest();

    const stub = buildStubRestic({
      repoDir: ctx.repoDir,
      now: () => new Date('2026-10-02T00:00:00Z'),
    });

    const controller = new AbortController();

    const seen: string[] = [];

    stub.state.onCommand = (command) => {
      seen.push(command);
      controller.abort(new Error('cancelled'));

      return Promise.resolve();
    };

    const work = {
      backup: () => stub.restic.backup(ctx.treeDir, [], controller.signal),
      check: () => stub.restic.check('5%', controller.signal),
    };

    await expect(work[row.command]()).rejects.toThrow('cancelled');

    expect({ seen, snapshots: stub.readSnapshots() }).toStrictEqual({
      seen: [row.command],
      snapshots: [],
    });
  },
);

test('it fails each prune with the next queued error, in order', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  restic.state.pruneErrors.push(new Error('locked'), new Error('bucket full'));

  await expect(restic.restic.prune()).rejects.toThrow('locked');
  await expect(restic.restic.prune()).rejects.toThrow('bucket full');
});

test('it records the repository commands in order', async () => {
  const ctx = setupTest();
  const restic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date() });

  await restic.restic.unlock();
  await restic.restic.backup(ctx.treeDir, []);
  await restic.restic.forget({ hourly: 1, daily: 0, weekly: 0 });
  await restic.restic.prune();
  await restic.restic.check('1/5');

  expect(restic.calls).toStrictEqual(['unlock', 'backup', 'forget', 'prune', 'check']);
});
