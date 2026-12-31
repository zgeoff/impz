import { expect, onTestFinished, test } from 'bun:test';
import { copyFile, stat } from 'node:fs/promises';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readDiskHeldArtifactIds } from '../../core/life/restore/read-disk-held-artifact-ids';
import { readImpByName } from '../../platform/db/list-imps';
import { updateImpSettings } from '../../platform/db/update-imp-settings';
import { runForkKillTrial } from '../../test-utils/imp-ops/run-fork-kill-trial';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { listGrants } from '../../test-utils/secrets/list-grants';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { DiskFullError } from '../../vm/storage/disk-full-error';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, options);

  // an agent that can give its guest a new identity, which a fork with memory needs
  ctx.fake.agent.version = '0.22.0';

  await ctx.createTestImage('base');

  const source = await createReadyImp(ctx.client, { name: 'dev' });

  return Object.assign(ctx, { source });
}

test('it shows no operation while a fork copies its source, and lets nobody cancel the copy', async () => {
  const copying = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const copies = { isHeld: false };

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    cloneDisk: async (from, to) => {
      if (copies.isHeld) {
        copying.resolve();

        await release.promise;
      }

      await copyFile(from, to);
    },
  });

  const before = await ctx.client.operations.list();

  copies.isHeld = true;

  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  await copying.promise;

  const during = await ctx.client.operations.list();
  const [capture] = await readOperationsOfKind(ctx.db, 'files.capture');

  invariant(capture);

  const read = await toSettledResult(ctx.client.operations.get({ id: capture.id }));
  const cancel = await toSettledResult(ctx.client.operations.cancel({ id: capture.id }));

  release.resolve();

  const fork = await forking;

  expect({ during, read, cancel, fork: fork.state }).toStrictEqual({
    during: before,
    read: { status: 'rejected', reason: expect.objectContaining({ code: 'NOT_FOUND' }) },
    cancel: { status: 'rejected', reason: expect.objectContaining({ code: 'NOT_FOUND' }) },
    fork: 'running',
  });
});

// The daemon before this one reads the copy again after a rollback, and knows no kind of its own
// for a fork.
test('it stores its copy of the source as a template capture', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const [capture] = await readOperationsOfKind(ctx.db, 'files.capture');

  expect(capture?.params).toStrictEqual({
    id: expect.toStartWith('tpl-'),
    kind: 'template',
    impID: ctx.source.id,
    holds: [{ holder: ctx.impd.forkHold.holder, label: null }],
    diskBytes: expect.any(Number),
    isHidden: true,
  });
});

test('it gives the fork a disk of the size of its source', async () => {
  const ctx = await setupTest();
  const forked = await ctx.client.imps.fork({ source: 'dev', name: 'copy' });
  const fork = await readImpByName(ctx.db, 'copy');
  const disk = await stat(ctx.storage.resolveImpPaths(ctx.source.id).disk);
  const copy = await stat(ctx.storage.resolveImpPaths(forked.id).disk);

  expect({ stored: fork?.diskBytes, copied: copy.size }).toStrictEqual({
    stored: disk.size,
    copied: disk.size,
  });
});

test('it names the service whose address clashes with the fork’s, before it copies the source', async () => {
  const copies = { count: 0 };

  const ctx = await setupTest({
    cloneDisk: async (from, to) => {
      copies.count += 1;

      await copyFile(from, to);
    },
  });

  await createReadyImp(ctx.client, { name: 'web', project: 'copy' });
  await seedServicePort(ctx.db, ctx.source.id, { service: 'web', port: 8080 });

  const before = copies.count;

  const refused = await toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));

  expect({ refused, copies: copies.count - before }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'CONFLICT',
        data: { kind: 'service', name: 'web' },
      }),
    },
    copies: 0,
  });
});

test('it says how much disk is free when the fork’s own disk does not fit, and leaves no fork', async () => {
  const copies = { count: 0 };

  const ctx = await setupTest({
    cloneDisk: async (from, to) => {
      copies.count += 1;

      // the image's copy, then the capture of the source, then the disk of the fork
      if (copies.count === 3) {
        throw new DiskFullError(1, 2, 3);
      }

      await copyFile(from, to);
    },
  });

  const refused = await toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));
  const left = await readImpByName(ctx.db, 'copy');

  expect({ refused, left }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'DISK_FULL',
        data: { availableBytes: 1, reserveBytes: 2, requestedBytes: 3 },
      }),
    },
    left: undefined,
  });
});

test('it leaves no fork when its create is cancelled, and says so to the caller of the fork', async () => {
  const copying = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const copies = { count: 0 };

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    cloneDisk: async (from, to) => {
      copies.count += 1;

      // the image's copy, then the capture of the source, then the disk of the fork
      if (copies.count === 3) {
        copying.resolve();

        await release.promise;
      }

      await copyFile(from, to);
    },
  });

  const forking = toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));

  await copying.promise;

  const [create] = await ctx.client.operations.list();

  invariant(create);

  await ctx.client.operations.cancel({ id: create.id });

  release.resolve();

  const refused = await forking;
  const imps = await ctx.client.imps.list();

  expect({ refused, imps: imps.map((imp) => imp.name) }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'PRECONDITION_FAILED',
        message: 'the create was cancelled',
      }),
    },
    imps: ['dev'],
  });
});

test('it keeps a fork whose boot fails in error, with the reason on it', async () => {
  const ctx = await setupTest();

  ctx.fake.queue('boot', 'fail');

  const refused = await toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));
  const fork = await ctx.client.imps.get({ name: 'copy' });
  const source = await ctx.client.imps.get({ name: 'dev' });
  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });
  const needed = await readDiskHeldArtifactIds(ctx.db, fork.id);

  expect({
    status: refused.status,
    fork: fork.state,
    error: fork.error,
    source: source.state,
    held,
    needed,
  }).toStrictEqual({
    status: 'rejected',
    fork: 'error',
    error: expect.any(String),
    source: 'running',
    held: [],
    needed: [],
  });
});

test.each([
  {
    loss: 'its token is removed',
    code: 'UNAUTHORIZED',
    lose: async (ctx: Awaited<ReturnType<typeof setupTest>>, token: string) => {
      await ctx.client.tokens.remove({ name: token });
    },
  },
  {
    loss: 'the source leaves its project',
    code: 'NOT_FOUND',
    lose: (ctx: Awaited<ReturnType<typeof setupTest>>) =>
      updateImpSettings(ctx.db, ctx.source.id, {
        cpu: { limit: null, weight: 100 },
        vcpus: ctx.source.vcpus,
        httpPort: ctx.source.httpPort,
        project: 'blog',
      }),
  },
])('it makes no memory fork when $loss during the copy, and drops what it saved', async (row) => {
  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
  });

  await ctx.client.imps.update({ name: 'dev', project: 'shop' });

  const token = await ctx.client.tokens.create({
    name: 'builder',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const snapshot = ctx.fake.hold('sleep');

  const forking = toSettledResult(
    ctx.buildClient(token.secret).imps.fork({ source: ctx.source.id, name: 'copy', memory: true }),
  );

  await snapshot.reached;

  await row.lose(ctx, 'builder');

  snapshot.release();

  const refused = await forking;
  const imps = await ctx.client.imps.list();
  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

  expect({
    refused,
    imps: imps.map((imp) => ({ name: imp.name, state: imp.state })),
    held,
  }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({ code: row.code }),
    },
    imps: [{ name: 'dev', state: 'running' }],
    held: [],
  });
});

test('it makes a memory fork with the disk size of its source, and tells of no resize', async () => {
  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
  });

  const source = await readImpByName(ctx.db, 'dev');
  const head = await ctx.db.log.readHead();

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const fork = await readImpByName(ctx.db, 'copy');
  const events = await readLoggedEvents(ctx.db, head);

  expect({
    diskBytes: fork?.diskBytes,
    isDiskGrowPending: fork?.isDiskGrowPending,
    changes: events.flatMap((event) =>
      event.ev === 'ImpChanged' && event.imp.name === 'copy' ? [event.reason] : [],
    ),
  }).toStrictEqual({
    diskBytes: source?.diskBytes,
    isDiskGrowPending: false,
    changes: ['slept'],
  });
});

test('it gives a fork its grants before its first process runs', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'registry', kind: 'npm', value: 'npm_test_registry' });
  await ctx.client.grants.add({ name: 'dev', secret: 'registry' });

  const boot = ctx.fake.hold('boot');
  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  await boot.reached;

  const grants = await listGrants(ctx, 'copy');

  boot.release();

  await forking;

  expect(grants).toStrictEqual([{ secret: 'registry', filter: null, scope: null }]);
});

// The last point of a fork races with the fork's answer, so it has a test of its own.
test.each([
  ...Array.from({ length: 35 }, (_, index) => ({ source: 'running', point: index + 1 }) as const),
  ...Array.from({ length: 33 }, (_, index) => ({ source: 'stopped', point: index + 1 }) as const),
])(
  'it leaves the $source source as it was, and a whole fork with its grants or none, when impd is killed at point $point',
  async (row) => {
    const trial = await runForkKillTrial(row);

    expect(trial).toStrictEqual({
      killed: true,
      points: row.point,
      source: row.source,
      fork: expect.toBeOneOf([
        null,
        {
          state: 'running',
          disk: 'written in dev',
          grants: ['gh'],
          needed: [],
          hasMemory: false,
        },
      ]),
      forkHolds: 0,
    });
  },
);

test.each(Array.from({ length: 51 }, (_, index) => index + 1))(
  'it leaves a sleeping source asleep or awake, and a whole fork with its grants or none, when impd is killed at point %d',
  async (point) => {
    const trial = await runForkKillTrial({ source: 'sleeping', point });

    expect(trial).toStrictEqual({
      killed: true,
      points: point,
      source: expect.toBeOneOf(['sleeping', 'running']),
      fork: expect.toBeOneOf([
        null,
        {
          state: 'running',
          disk: 'written in dev',
          grants: ['gh'],
          needed: [],
          hasMemory: false,
        },
      ]),
      forkHolds: 0,
    });
  },
);

test.each(Array.from({ length: 24 }, (_, index) => index + 1))(
  'it leaves a sleeping source asleep when impd is killed at point %d of a fork of its checkpoint',
  async (point) => {
    const trial = await runForkKillTrial({ source: 'sleeping', checkpoint: 'v1', point });

    expect(trial).toStrictEqual({
      killed: true,
      points: point,
      source: 'sleeping',
      fork: expect.toBeOneOf([
        null,
        {
          state: 'running',
          disk: 'written in dev',
          grants: ['gh'],
          needed: [],
          hasMemory: false,
        },
      ]),
      forkHolds: 0,
    });
  },
);

test.each([
  { source: 'running', point: 36, left: 'running' },
  { source: 'stopped', point: 34, left: 'stopped' },
  { source: 'sleeping', point: 52, left: 'running' },
  { source: 'sleeping', checkpoint: 'v1', point: 25, left: 'sleeping' },
] as const)(
  'it keeps the finished fork when impd is killed at point $point, the last of a fork of a $source source',
  async (row) => {
    const trial = await runForkKillTrial(row);

    expect(trial).toStrictEqual({
      killed: expect.any(Boolean),
      points: row.point,
      source: row.left,
      fork: {
        state: 'running',
        disk: 'written in dev',
        grants: ['gh'],
        needed: [],
        hasMemory: false,
      },
      forkHolds: 0,
    });
  },
);

test('it keeps the finished memory fork when impd is killed at its last point', async () => {
  const trial = await runForkKillTrial({ source: 'running', memory: true, point: 26 });

  expect(trial).toStrictEqual({
    killed: expect.any(Boolean),
    points: 26,
    source: 'running',
    fork: {
      state: 'sleeping',
      disk: 'written in dev',
      grants: ['gh'],
      needed: [],
      hasMemory: true,
    },
    forkHolds: 0,
  });
});

test.each(Array.from({ length: 25 }, (_, index) => index + 1))(
  'it leaves the source running, and a whole memory fork with its grants or none, when impd is killed at point %d',
  async (point) => {
    const trial = await runForkKillTrial({ source: 'running', memory: true, point });

    expect(trial).toStrictEqual({
      killed: true,
      points: point,
      source: 'running',
      fork: expect.toBeOneOf([
        null,
        {
          state: 'sleeping',
          disk: 'written in dev',
          grants: ['gh'],
          needed: [],
          hasMemory: true,
        },
      ]),
      forkHolds: 0,
    });
  },
);

// A point past the last has no kill test yet: raise the counts of the tests above with this one.
test.each([
  { source: 'running', point: 37 },
  { source: 'running', memory: true, point: 27 },
  { source: 'stopped', point: 35 },
  { source: 'sleeping', point: 53 },
  { source: 'sleeping', checkpoint: 'v1', point: 26 },
] as const)('it never reaches a point $point in a fork of a $source source', async (row) => {
  const trial = await runForkKillTrial(row);

  expect({ killed: trial.killed, points: trial.points }).toStrictEqual({
    killed: false,
    points: row.point - 1,
  });
});
