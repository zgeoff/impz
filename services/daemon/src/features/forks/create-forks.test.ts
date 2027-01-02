import { expect, onTestFinished, test } from 'bun:test';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient, waitForOperation } from '@impz/client';
import { readOperationsOfKind } from '@impz/durable';
import { TEST_TOKEN } from '@impz/testing';
import { buildSettledClient } from '@impz/testing/stand-in/build-settled-client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { RPCHandler } from '@orpc/server/fetch';
import { toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import type { Principal } from '../../api/types';
import { buildDiskFullRefusal } from '../../core/errors/build-disk-full-refusal';
import { RefusalError } from '../../core/errors/refusal-error';
import { readDiskHeldArtifactIds } from '../../core/life/restore/read-disk-held-artifact-ids';
import { readImpById, readImpByName } from '../../core/rows/list-imps';
import { readImpByRef } from '../../core/rows/read-imp-by-ref';
import { updateImpSettings } from '../../core/rows/update-imp-settings';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { readCallAudit } from '../../services/access/audit/read-call-audit';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { buildMockNewCheckpoint } from '../../test-utils/features/build-mock-new-checkpoint';
import { runForkKillTrial } from '../../test-utils/features/run-fork-kill-trial';
import { seedAdoptedCheckpoint } from '../../test-utils/features/seed-adopted-checkpoint';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestCatalog } from '../../test-utils/platform/create-test-catalog';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { seedAwakeUntil } from '../../test-utils/platform/seed-awake-until';
import { seedImageContent } from '../../test-utils/platform/seed-image-content';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/services/build-mock-token-record';
import { listGrants } from '../../test-utils/services/list-grants';
import { removeTokenRecord } from '../../test-utils/services/remove-token-record';
import { writeTokenRecord } from '../../test-utils/services/write-token-record';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubZfs } from '../../test-utils/vm/build-stub-zfs';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { seedLegacyZfsCheckpoint } from '../../test-utils/vm/seed-legacy-zfs-checkpoint';
import { seedLegacyZfsImage } from '../../test-utils/vm/seed-legacy-zfs-image';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';
import { createZfsBackend } from '../../vm/storage/zfs/zfs-backend';
import { seedImpExposure } from '../public-exposure/test-utils/seed-imp-exposure';

interface ForkCall {
  readonly source: string;
  readonly name: string;
  readonly project?: string | null;
}

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  // Bun keeps the callbacks until the file ends. Closures here keep each daemon alive too.
  onTestFinished(stack.disposeAsync.bind(stack));

  const steps: string[] = [];
  const cloneDisk = options.cloneDisk ?? copyFile;

  const gate = {
    isReached: () => false,
    reached: Promise.withResolvers<void>(),
    released: Promise.withResolvers<void>(),
  };

  // Bun treats a callback with one argument as a request for a done callback.
  onTestFinished(gate.released.resolve.bind(undefined, undefined));

  const ctx = await startTestImpd(stack, {
    ...options,
    cloneDisk: async (from, to) => {
      steps.push(`clone ${from}`);

      await cloneDisk(from, to);
    },
    boundaries: {
      ...(options.guest === undefined && {
        freezer: {
          freeze: () => {
            steps.push('freeze');

            return Promise.resolve();
          },
          thaw: () => {
            steps.push('thaw');

            return Promise.resolve();
          },
        },
      }),
      readDiskSpace: async () => {
        if (gate.isReached()) {
          gate.isReached = () => false;

          gate.reached.resolve();

          await gate.released.promise;
        }

        return { usedBytes: 0, availableBytes: 1024 ** 4 };
      },
      ...options.boundaries,
    },
  });

  // an agent that can give its guest a new identity, which a fork with memory needs
  ctx.fake.agent.version = '0.22.0';

  const image = await ctx.createTestImage('base');
  const source = await createReadyImp(ctx.client, { name: 'dev' });

  return Object.assign(ctx, {
    image,
    source,
    listCalls: async (principal: Principal, query: { readonly name?: string } = {}) => {
      const calls = await readCallAudit(
        { audit: ctx.impd.audit, imps: ctx.impd.tableCore.imps },
        { principal, nowMs: ctx.now() },
        query,
      );

      return requireAnswer(calls);
    },

    // each freeze, clone and thaw, in order
    steps,

    // Stops the next fork of the imp once the imp is free again, where the fork has no row yet: a
    // create reads the disk space just before it writes the row.
    holdCreateOfFork: (sourceID: string) => {
      gate.isReached = () => ctx.impd.imps.countTurnQueue(sourceID) === 0;
    },
    reachedCreate: gate.reached.promise,
    releaseCreate: () => {
      gate.released.resolve();
    },

    // forks as a caller of any kind, such as one that signed in with OAuth
    callFork: (principal: Principal, input: ForkCall) => {
      const handler = new RPCHandler(ctx.impd.api.router);

      const client = createImpClient({
        url: 'http://impd.test',
        token: TEST_TOKEN,
        fetch: async (request) => {
          const result = await handler.handle(request, {
            prefix: '/rpc',
            context: { principal, ends: null },
          });

          invariant(result.matched);

          return result.response;
        },
      });

      return buildSettledClient(client).imps.fork(input);
    },
    listForkFiles: () => ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder }),
    listNames: async () => {
      const imps = await ctx.client.imps.list();

      return imps.map((imp) => imp.name);
    },
  });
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

test('it answers with the create of the fork while the fork boots, and ends it with the fork running', async () => {
  const ctx = await setupTest();

  const client = ctx.buildRawClient(TEST_TOKEN);
  const boot = ctx.fake.hold('boot');

  const answer = await client.imps.fork({ source: 'dev', name: 'copy' });

  invariant(answer.operationID !== null);

  boot.release();

  const ended = await waitForOperation(client, answer.operationID);
  const fork = await client.imps.get({ name: 'copy' });

  expect({ answer, kind: ended.kind, impID: ended.impID, state: fork.state }).toStrictEqual({
    answer: { operationID: ended.id, state: 'running', result: null, error: null },
    kind: 'imp.create',
    impID: fork.id,
    state: 'running',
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
        throw new RefusalError(buildDiskFullRefusal(1, 2, 3));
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
        message: expect.stringContaining('disk'),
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
        code: 'CANCELLED',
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

test('it forks a checkpoint as the disk was then, into an imp of its own with the shape of its source', async () => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'api', vcpus: 3, memoryMib: 1024 });

  const disk = ctx.storage.resolveImpPaths(source.id).disk;

  await writeFile(disk, 'port=1');

  await ctx.client.checkpoints.create({ name: 'api', label: 'v1' });

  await writeFile(disk, 'port=2');

  const fork = await ctx.client.imps.fork({ source: 'api', name: 'old', checkpoint: 'v1' });

  const [sourceNow, forkNow] = await Promise.all([
    readImpByName(ctx.db, 'api'),
    readImpByName(ctx.db, 'old'),
  ]);

  const copied = await readFile(ctx.storage.resolveImpPaths(fork.id).disk, 'utf8');

  expect({
    state: fork.state,
    vcpus: fork.vcpus,
    memoryMib: forkNow?.memoryMib,
    hasOwnSlot: forkNow?.slot !== sourceNow?.slot,
    source: sourceNow?.id,
    copied,
  }).toStrictEqual({
    state: 'running',
    vcpus: 3,
    memoryMib: 1024,
    hasOwnSlot: true,
    source: source.id,
    copied: 'port=1',
  });

  expect(fork.id).not.toBe(source.id);
  expect(fork.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
});

test('it forks the live disk while the guest is frozen, into an imp with no checkpoints', async () => {
  const ctx = await setupTest();

  const disk = ctx.storage.resolveImpPaths(ctx.source.id).disk;

  await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  await writeFile(disk, 'port=2');

  const seen = ctx.steps.length;

  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'now' });
  const checkpoints = await ctx.client.checkpoints.list({ name: 'now' });
  const copied = await readFile(ctx.storage.resolveImpPaths(fork.id).disk, 'utf8');

  expect({
    id: fork.id,
    steps: ctx.steps.slice(seen, seen + 3),
    state: fork.state,
    image: fork.image,
    copied,
    checkpoints,
  }).toStrictEqual({
    id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
    steps: ['freeze', `clone ${disk}`, 'thaw'],
    state: 'running',
    image: 'base',
    copied: 'port=2',
    checkpoints: [],
  });
});

test.each(['fulfilled', 'rejected'] as const)(
  'it forks a saved disk with the current address of a service when the add was %s',
  async (addStatus) => {
    const ctx = await setupTest();

    const vsock = ctx.fake.findVsockPath(ctx.source.id);

    invariant(vsock !== null);

    await using stack = new AsyncDisposableStack();

    const guest = await startTestGuest(vsock, { stack });

    const disk = ctx.storage.resolveImpPaths(ctx.source.id).disk;

    await ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['httpd', '-p', '8080'] },
    });

    await writeFile(disk, 'web listens on 8080');

    await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });
    await ctx.client.services.remove({ name: 'dev', service: 'web' });

    if (addStatus === 'rejected') {
      guest.cutNextServiceChange('before');
    }

    const added = await toSettledResult(
      ctx.client.services.add({
        name: 'dev',
        service: { name: 'web', argv: ['httpd', '-p', '9090'] },
        port: 9090,
      }),
    );

    await writeFile(disk, 'later live disk');

    const requests = guest.requests.length;
    const seen = ctx.steps.length;

    const fork = await ctx.client.imps.fork({ source: 'dev', name: 'old', checkpoint: 'v1' });
    const copied = await readFile(ctx.storage.resolveImpPaths(fork.id).disk, 'utf8');
    const stored = await readImpById(ctx.db, fork.id);
    const source = await ctx.client.imps.get({ name: 'dev' });

    expect({
      status: added.status,
      copied,
      ports: stored?.servicePorts,
      sourceRequests: guest.requests.slice(requests).map((request) => request.op),
      isSourceFrozen: ctx.steps.slice(seen).includes('freeze'),
      source: source.state,
    }).toStrictEqual({
      status: addStatus,
      copied: 'web listens on 8080',
      ports: { web: 9090 },
      sourceRequests: [],
      isSourceFrozen: false,
      source: 'running',
    });
  },
);

test.each([
  { from: 'a checkpoint', target: { checkpoint: 'v1' } },
  { from: 'the live disk', target: {} },
])('it gives a fork of $from the HTTP port of its source', async (row) => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'api', httpPort: 3000 });

  await ctx.client.checkpoints.create({ name: 'api', label: 'v1' });

  const fork = await ctx.client.imps.fork({ source: 'api', name: 'copy', ...row.target });

  expect(fork.httpPort).toBe(3000);
});

test.each([
  { from: 'the live disk', target: {} },
  { from: 'a checkpoint', target: { checkpoint: 'before-update' } },
])(
  'it forks $from without the exposure, the rows of a feature, the hold or the checkpoints of its source, which keeps them',
  async (row) => {
    const catalog = createTestCatalog();

    const ctx = await setupTest(catalog.options);

    const awakeUntilMs = ctx.now() + 900_000;

    await seedImpExposure(ctx.db, ctx.source.id, {
      auth: 'token',
      user: null,
      hash: 'example-hash',
    });

    const saved = await ctx.client.checkpoints.create({ name: 'dev', label: 'before-update' });

    await ctx.client.checkpoints.pin({ name: 'dev', checkpoint: saved.id });
    await catalog.add(ctx.impd.tableCore, ctx.source.id, 'observing');

    await seedAwakeUntil(ctx.impd.tableCore, ctx.source.id, awakeUntilMs);

    const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy', ...row.target });
    const checkpoints = await ctx.client.checkpoints.listDetails({ name: 'copy' });
    const sourceCheckpoints = await ctx.client.checkpoints.listDetails({ name: 'dev' });
    const source = await ctx.client.imps.get({ name: 'dev' });

    expect({
      public: fork.public,
      left: fork.left,
      holdUntil: fork.holdUntil,
      catalog: await catalog.list(fork.id),
      checkpoints,
      sourcePublic: source.public,
      sourceHoldUntil: source.holdUntil,
      sourceCatalog: await catalog.list(source.id),
      sourceCheckpoints: sourceCheckpoints.map((checkpoint) => ({
        id: checkpoint.id,
        label: checkpoint.label,
        pinned: checkpoint.pinned,
      })),
    }).toStrictEqual({
      public: undefined,
      left: [{ what: 'exposure', why: 'a fork starts private' }],
      holdUntil: undefined,
      catalog: [],
      checkpoints: [],
      sourcePublic: { auth: 'token' },
      sourceHoldUntil: new Date(awakeUntilMs),
      sourceCatalog: ['observing'],
      sourceCheckpoints: [{ id: saved.id, label: 'before-update', pinned: true }],
    });
  },
);

test('it makes the caller the owner of a fork', async () => {
  const ctx = await setupTest();

  const caller = { iss: 'host:test', sub: 'token:second' };

  await ctx.callFork(buildMockPrincipal({ id: caller, revokedBy: [] }), {
    source: 'dev',
    name: 'copy',
  });

  const fork = await readImpByName(ctx.db, 'copy');

  expect(fork?.owner).toStrictEqual(caller);
});

test('it gives a fork its source’s image digest after the image’s name takes a new one', async () => {
  const ctx = await setupTest();

  await seedImageContent(ctx, ctx.image.id, {
    ref: ctx.image.ref,
    digest: 'sha256:readded',
    sizeBytes: ctx.image.sizeBytes,
  });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const fork = await readImpByName(ctx.db, 'copy');

  expect(fork?.imageDigest).toBe('sha256:base');
});

test.each([
  { from: 'the live disk', target: {} },
  { from: 'a checkpoint', target: { checkpoint: 'v1' } },
])('it boots a fork of $from with a new identity, and leaves its source as it was', async (row) => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  const before = await readImpByName(ctx.db, 'dev');

  const boots = ctx.fake.boots.length;

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', ...row.target });

  const after = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.boots.slice(boots)).toStrictEqual([{ hostname: 'copy', isIdentityReset: true }]);
  expect(after).toStrictEqual(before);
});

test('it keeps the new identity of a fork pending until a boot reports it done', async () => {
  const ctx = await setupTest();

  ctx.fake.setIdentityReset('failed');

  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const fork = await readImpByName(ctx.db, 'copy');

  expect(fork?.isIdentityResetPending).toBeTrue();
});

test.each([
  { copy: 'has never started', start: false },
  { copy: 'has a new identity already', start: true },
])('it boots a fork of a template’s copy that $copy with a new identity', async (row) => {
  const ctx = await setupTest();

  await ctx.client.templates.create({ imp: 'dev', name: 'tools' });
  await ctx.impd.imps.createImp({ name: 'tooled', image: 'tools', start: row.start });

  const boots = ctx.fake.boots.length;

  await ctx.client.imps.fork({ source: 'tooled', name: 'copy' });

  expect(ctx.fake.boots.slice(boots)).toStrictEqual([{ hostname: 'copy', isIdentityReset: true }]);
});

test('it keeps a fork of an imp that has backups off out of them too', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'chat', backup: false });

  const fork = await ctx.client.imps.fork({ source: 'chat', name: 'copy' });

  expect(fork.backup).toBe(false);
});

test('it answers NOT_FOUND for an unknown source, and makes no imp', async () => {
  const ctx = await setupTest();

  const forking = ctx.client.imps.fork({ source: 'gone', name: 'copy' });

  await expect(forking).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'gone' },
  });

  const names = await ctx.listNames();

  expect(names).toStrictEqual(['dev']);
});

test('it names a missing checkpoint before a name that another imp has', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'copy' });

  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'absent' });

  await expect(forking).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'checkpoint', name: 'absent' },
  });
});

test('it refuses the memory of a checkpoint, which has none', async () => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  const forking = ctx.client.imps.fork({
    source: 'dev',
    name: 'copy',
    checkpoint: 'v1',
    memory: true,
  });

  await expect(forking).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a memory fork copies a running imp; it takes no checkpoint',
  });
});

test('it answers FILES_MISSING for a checkpoint whose disk is gone, and makes no imp', async () => {
  const ctx = await setupTest();
  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  const [files] = await ctx.db
    .selectFrom('artifacts')
    .select('storage_key')
    .where('id', '=', checkpoint.id)
    .execute();

  invariant(files);

  await ctx.storage.removeArtifact(files.storage_key);

  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'v1' });

  await expect(forking).rejects.toMatchObject({
    code: 'FILES_MISSING',
    message: `Checkpoint ${checkpoint.id} has no disk to fork.`,
  });

  const names = await ctx.listNames();

  expect(names).toStrictEqual(['dev']);
});

test('it answers INVALID_STATE for a source that is still being created', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'new' });

  const forking = ctx.client.imps.fork({ source: 'new', name: 'copy' });

  await expect(forking).rejects.toMatchObject({ code: 'INVALID_STATE' });

  const names = await ctx.listNames();

  expect(names).not.toContain('copy');
});

test('it refuses a memory fork of a guest whose agent is too old for it', async () => {
  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
  });

  const paths = buildTestVmPaths(ctx.dataDir, ctx.source.id);
  const identity = readVmIdentity(paths);

  invariant(identity !== null);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.0.1' });

  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await expect(forking).rejects.toMatchObject({ code: 'AGENT_OUTDATED', defined: true });

  const names = await ctx.listNames();

  expect(names).not.toContain('copy');
});

test.each([
  { memory: true, env: {} },
  { memory: false, env: { IMP_MEMORY_FORKS: 'false' } },
])('it says $memory to memory forks on a host with the settings $env', async (row) => {
  const ctx = await setupTest({ env: row.env });
  const info = await ctx.client.system.info();

  expect(info.features?.memoryForks).toBe(row.memory);
});

test.each([
  { state: 'running', capture: 'disk', former: 'absent' },
  { state: 'sleeping', capture: 'disk', former: 'absent' },
  { state: 'stopped', capture: 'disk', former: 'absent' },
  { state: 'running', capture: 'disk', former: 'unaddressed' },
  { state: 'running', capture: 'memory', former: 'absent' },
  { state: 'running', capture: 'memory', former: 'addressed' },
  { state: 'sleeping', capture: 'memory', former: 'unaddressed' },
] as const)(
  'it answers BUSY to a live $capture fork from $state while an address is unsettled ($former), and forks once it is settled',
  async (example) => {
    const ctx = await setupTest({
      cgroups: buildStubCpuCgroups().cgroups,
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
    });

    const vsock = ctx.fake.findVsockPath(ctx.source.id);

    invariant(vsock !== null);

    await using stack = new AsyncDisposableStack();

    const guest = await startTestGuest(vsock, { stack });

    if (example.former !== 'absent') {
      await ctx.client.services.add({
        name: 'dev',
        service: { name: 'web', argv: ['httpd', '-p', '8080'] },
        ...(example.former === 'addressed' && { port: 8080 }),
      });
    }

    guest.cutNextServiceChange('before');

    await expect(
      ctx.client.services.add({
        name: 'dev',
        service: { name: 'web', argv: ['httpd', '-p', '9090'] },
        port: 9090,
        replace: example.former !== 'absent',
      }),
    ).rejects.toThrow();

    if (example.state === 'sleeping') {
      await ctx.client.imps.sleep({ name: 'dev' });
    }

    if (example.state === 'stopped') {
      await ctx.client.imps.stop({ name: 'dev' });
    }

    const request = { source: 'dev', name: 'forked', memory: example.capture === 'memory' };
    const requests = guest.requests.length;
    const wakes = ctx.fake.wakes.length;
    const snapshots = ctx.fake.snapshotTypes.length;
    const boots = ctx.fake.boots.length;
    const seen = ctx.steps.length;

    const refused = await toSettledResult(ctx.client.imps.fork(request));
    const source = await ctx.client.imps.get({ name: 'dev' });
    const names = await ctx.listNames();
    const held = await ctx.listForkFiles();

    expect({
      refused,
      held,
      state: source.state,
      names,
      requests: guest.requests.length - requests,
      wakes: ctx.fake.wakes.length - wakes,
      snapshots: ctx.fake.snapshotTypes.length - snapshots,
      steps: ctx.steps.slice(seen),
      boots: ctx.fake.boots.length - boots,
    }).toStrictEqual({
      refused: {
        status: 'rejected',
        reason: expect.objectContaining({
          code: 'BUSY',
          message: expect.stringContaining(
            'Use impz start for a stopped source or impz wake for a sleeping source.',
          ),
        }),
      },
      held: [],
      state: example.state,
      names: ['dev'],
      requests: 0,
      wakes: 0,
      snapshots: 0,
      steps: [],
      boots: 0,
    });

    if (example.state === 'stopped') {
      await ctx.client.imps.start({ name: 'dev' });
    }

    if (example.state === 'sleeping') {
      await ctx.client.imps.wake({ name: 'dev' });
    }

    await ctx.client.services.list({ name: 'dev' });

    const fork = await ctx.client.imps.fork(request);
    const stored = await readImpById(ctx.db, fork.id);

    expect({
      state: fork.state,
      ports: stored?.servicePorts,
    }).toStrictEqual({
      state: example.capture === 'memory' ? 'sleeping' : 'running',
      ports: example.former === 'addressed' ? { web: 8080 } : {},
    });
  },
);

test('it forks a checkpoint while an address of its source is changing', async () => {
  const ctx = await setupTest();

  const vsock = ctx.fake.findVsockPath(ctx.source.id);

  invariant(vsock !== null);

  await using stack = new AsyncDisposableStack();

  const guest = await startTestGuest(vsock, { stack });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  guest.cutNextServiceChange('before');

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['httpd', '-p', '9090'] },
      port: 9090,
    }),
  ).rejects.toThrow();

  const live = await toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));
  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'v1' });
  const held = await ctx.listForkFiles();

  expect({ live, state: fork.state, held }).toStrictEqual({
    live: { status: 'rejected', reason: expect.objectContaining({ code: 'BUSY' }) },
    state: 'running',
    held: [],
  });
});

test('it holds the addresses of services while a memory fork copies its source, and frees them before the fork exists', async () => {
  const ctx = await setupTest({
    guest: {},
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
  });

  const add = { name: 'dev', service: { name: 'web', argv: ['httpd'] }, port: 9090 };
  const pause = ctx.fake.holdCall('pause', 'before');
  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await pause.reached;

  const during = await toSettledResult(ctx.client.services.add(add));

  ctx.holdCreateOfFork(ctx.source.id);
  pause.release();

  await ctx.reachedCreate;

  const [fork] = await ctx.db.selectFrom('imps').select('id').where('name', '=', 'copy').execute();

  await ctx.client.services.add(add);

  ctx.releaseCreate();

  await forking;

  const copied = await readImpByName(ctx.db, 'copy');
  const source = await readImpByName(ctx.db, 'dev');

  expect({
    during,
    fork,
    copied: copied?.servicePorts,
    source: source?.servicePorts,
  }).toStrictEqual({
    during: { status: 'rejected', reason: expect.objectContaining({ code: 'BUSY' }) },
    fork: undefined,
    copied: {},
    source: { web: 9090 },
  });
});

test('it holds the addresses of services while a disk fork copies its source, and frees them before the fork exists', async () => {
  const copying = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const copies = { isHeld: false };

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    guest: {},
    cloneDisk: async (from, to) => {
      if (copies.isHeld) {
        copies.isHeld = false;

        copying.resolve();

        await release.promise;
      }

      await copyFile(from, to);
    },
  });

  const add = { name: 'dev', service: { name: 'web', argv: ['httpd'] }, port: 9090 };

  copies.isHeld = true;

  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  await copying.promise;

  const during = await toSettledResult(ctx.client.services.add(add));

  ctx.holdCreateOfFork(ctx.source.id);
  release.resolve();

  await ctx.reachedCreate;

  const [fork] = await ctx.db.selectFrom('imps').select('id').where('name', '=', 'copy').execute();

  await ctx.client.services.add(add);

  ctx.releaseCreate();

  await forking;

  const copied = await readImpByName(ctx.db, 'copy');
  const source = await readImpByName(ctx.db, 'dev');

  expect({
    during,
    fork,
    copied: copied?.servicePorts,
    source: source?.servicePorts,
  }).toStrictEqual({
    during: { status: 'rejected', reason: expect.objectContaining({ code: 'BUSY' }) },
    fork: undefined,
    copied: {},
    source: { web: 9090 },
  });
});

test('it makes no fork when its source is removed before the fork exists, and leaves nothing', async () => {
  const ctx = await setupTest();

  ctx.holdCreateOfFork(ctx.source.id);

  const forking = toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));

  await ctx.reachedCreate;

  await ctx.client.imps.remove({ name: 'dev' });

  ctx.releaseCreate();

  const refused = await forking;
  const names = await ctx.listNames();
  const held = await ctx.listForkFiles();

  expect({ refused, names, held }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'CONFLICT',
        message: 'imp dev changed during the fork; the fork was not made',
      }),
    },
    names: [],
    held: [],
  });
});

test('it makes no fork when its source is made again under its name before the fork exists', async () => {
  const ctx = await setupTest();

  ctx.holdCreateOfFork(ctx.source.id);

  const forking = toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));

  await ctx.reachedCreate;

  await ctx.client.imps.remove({ name: 'dev' });

  const remade = await seedProjectImp(ctx, { name: 'dev' });

  ctx.releaseCreate();

  const refused = await forking;
  const imps = await ctx.client.imps.list();

  expect({ refused, imps: imps.map((imp) => imp.id) }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'CONFLICT',
        message: 'imp dev changed during the fork; the fork was not made',
      }),
    },
    imps: [remade.id],
  });
});

test('it makes no fork when another imp takes its name during the copy, and lets the copy go', async () => {
  const ctx = await setupTest();

  ctx.holdCreateOfFork(ctx.source.id);

  const forking = toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));

  await ctx.reachedCreate;

  const taker = await seedProjectImp(ctx, { name: 'copy' });

  ctx.releaseCreate();

  const refused = await forking;
  const copy = await ctx.client.imps.get({ name: 'copy' });
  const held = await ctx.listForkFiles();

  expect({ refused, copy: copy.id, held }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'CONFLICT',
        data: { kind: 'imp', name: 'copy' },
      }),
    },
    copy: taker.id,
    held: [],
  });
});

test('it refuses a name that another imp has before it freezes or copies the source', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'copy' });

  const seen = ctx.steps.length;

  const refused = await toSettledResult(ctx.client.imps.fork({ source: 'dev', name: 'copy' }));

  expect({ refused, steps: ctx.steps.slice(seen) }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'CONFLICT',
        data: { kind: 'imp', name: 'copy' },
      }),
    },
    steps: [],
  });
});

test('it forks a checkpoint while the source is busy, and the source notices nothing', async () => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  const before = await readImpById(ctx.db, ctx.source.id);

  const release = Promise.withResolvers<void>();
  const seen = ctx.steps.length;

  onTestFinished(() => {
    release.resolve();
  });

  const busy = ctx.impd.imps.withImp({ id: ctx.source.id, by: 'impd' }, () => release.promise);

  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'v1' });
  const after = await readImpById(ctx.db, ctx.source.id);

  release.resolve();

  await busy;

  const held = await ctx.listForkFiles();

  const disk = ctx.storage.resolveImpPaths(ctx.source.id).disk;

  expect({ state: fork.state, after, held }).toStrictEqual({
    state: 'running',
    after: before,
    held: [],
  });

  expect(ctx.steps.slice(seen)).toStrictEqual([expect.stringMatching(/^clone /u)]);
  expect(ctx.steps.slice(seen)).not.toContain(`clone ${disk}`);
});

test('it makes no fork of a checkpoint that is removed with its files before the fork exists', async () => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  ctx.holdCreateOfFork(ctx.source.id);

  const forking = toSettledResult(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'v1' }),
  );

  await ctx.reachedCreate;

  await ctx.client.checkpoints.remove({ name: 'dev', checkpoint: 'v1' });

  await runArtifactRetention(ctx);

  ctx.releaseCreate();

  const refused = await forking;

  expect({ refused, names: await ctx.listNames() }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'NOT_FOUND',
        data: { kind: 'checkpoint', name: 'v1' },
      }),
    },
    names: ['dev'],
  });
});

test('it keeps no saved files of a fork on xfs, whose disk is a copy of them', async () => {
  const ctx = await setupTest();
  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy' });
  const held = await ctx.listForkFiles();
  const needed = await readDiskHeldArtifactIds(ctx.db, fork.id);

  expect({ held, needed }).toStrictEqual({ held: [], needed: [] });
});

test.each([
  { from: 'the live disk', target: {}, files: 'tpl-' },
  {
    from: 'a migrated checkpoint, whose files are a snapshot',
    target: { checkpoint: 'old' },
    files: 'cp-stone',
  },
])(
  'it keeps the files of a fork of $from on zfs until the fork goes, for its disk is a clone of them',
  async (row) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'forks-'));

    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

    const zfs = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });
    const host = { run: zfs.run, dataDir, root: 'tank/imp' };

    await zfs.run(['zfs', 'create', 'tank/imp/images']);

    await seedLegacyZfsImage(host, 'sha256:base', (directory) =>
      writeFile(join(directory, 'rootfs.ext4'), 'rootfs'),
    );

    const ctx = await setupTest({
      dataDir,
      createStorage: () =>
        createZfsBackend({
          ...host,
          readMounts: zfs.readMounts,
          readModuleVersion: () => '2.4.4',
        }),
    });

    await seedLegacyZfsCheckpoint(host, ctx.source.id, 'cp-stone');

    await seedAdoptedCheckpoint(
      ctx.db,
      buildMockNewCheckpoint({
        id: 'cp-stone',
        impId: ctx.source.id,
        label: 'old',
        diskBytes: 6,
      }),
    );

    const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy', ...row.target });
    const held = await ctx.listForkFiles();
    const needed = await readDiskHeldArtifactIds(ctx.db, fork.id);

    await ctx.client.imps.remove({ name: 'copy' });

    const left = await readDiskHeldArtifactIds(ctx.db, fork.id);

    expect({ state: fork.state, held, needed, left }).toStrictEqual({
      state: 'running',
      held: [],
      needed: [expect.toStartWith(row.files)],
      left: [],
    });
  },
);

test('it forks an imp whose image has gone, and keeps its main port', async () => {
  const ctx = await setupTest();
  const saved = await ctx.createTestImage('saved');

  await ctx.impd.imps.createImp({
    name: 'opal',
    httpPort: 8462,
    image: {
      kind: 'absent',
      name: 'removed',
      digest: 'sha256:vanished',
      arch: readHostGuestArch(),
    },
    diskFiles: { id: saved.id, diskBytes: 1024 * 1024 },
  });

  const fork = await ctx.client.imps.fork({ source: 'opal', name: 'agate' });

  expect({ httpPort: fork.httpPort, image: fork.image }).toStrictEqual({
    httpPort: 8462,
    image: 'removed',
  });
});

test('it refuses a source whose image files are for another architecture', async () => {
  const ctx = await setupTest();
  const foreign = await ctx.createTestImage('foreign', 'arm64');

  await seedImageContent(ctx, foreign.id, {
    arch: readHostGuestArch() === 'x86_64' ? 'arm64' : 'x86_64',
  });

  await ctx.impd.imps.createImp({
    name: 'odd',
    image: 'base',
    imageArtifactId: foreign.id,
    imageDigest: foreign.digest,
    start: false,
  });

  const forking = ctx.client.imps.fork({ source: 'odd', name: 'copy' });

  await expect(forking).rejects.toThrow(`and this host boots ${readHostGuestArch()} guests`);

  const names = await ctx.listNames();

  expect(names).not.toContain('copy');
});

test('it gives the fork the project and labels of its source when the call names none', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop', labels: { tier: 'web' } });

  const fork = await ctx.client.imps.fork({ source: 'shop/pr-142', name: 'pr-143' });

  expect([fork.project, fork.labels]).toStrictEqual(['shop', { tier: 'web' }]);
});

test('it gives the fork the project and labels that the call names', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop', labels: { tier: 'web' } });

  const fork = await ctx.client.imps.fork({
    source: 'shop/pr-142',
    name: 'pr-143',
    project: 'blog',
    labels: { env: 'dev' },
  });

  expect([fork.project, fork.labels]).toStrictEqual(['blog', { env: 'dev' }]);
});

test('it puts the fork in no project when the call names a null project', async () => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });
  const fork = await ctx.client.imps.fork({ source: source.id, name: 'pr-143', project: null });
  const stored = await readImpByRef(ctx.db, { kind: 'id', id: fork.id });

  expect(stored).toMatchObject({ name: 'pr-143', project: null });
});

test('it puts the fork of an imp named by its ID in the project of that imp', async () => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const fork = await ctx.callFork(principal, { source: source.id, name: 'pr-143' });

  expect([fork.name, fork.project]).toStrictEqual(['pr-143', 'shop']);
});

test('it refuses a fork into no project to a caller limited to the project of the source', async () => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const forking = ctx.callFork(principal, { source: source.id, name: 'pr-143', project: null });

  await expect(forking).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const names = await ctx.listNames();

  expect(names).not.toContain('pr-143');
});

test('it gives the fork an address for each service of its source that has one', async () => {
  const ctx = await setupTest();

  await seedServicePort(ctx.db, ctx.source.id, { service: 'web', port: 3000 });
  await seedServicePort(ctx.db, ctx.source.id, { service: 'api', port: 4000 });

  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy' });
  const urls = await ctx.client.imps.url({ name: 'copy' });
  const stored = await readImpById(ctx.db, fork.id);

  expect([urls.addresses, stored?.servicePorts]).toStrictEqual([
    [
      { kind: 'local', url: fork.url, service: null },
      { kind: 'local', url: fork.url.replace('copy', 'api--copy'), service: 'api' },
      { kind: 'local', url: fork.url.replace('copy', 'web--copy'), service: 'web' },
    ],
    { api: 4000, web: 3000 },
  ]);
});

test('it records a fork by its own ID, which a grant on its owner reaches, not an imp with no project that holds its name', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const forker = buildMockPrincipal({
    revokedBy: [],
    id: { iss: 'host:test', sub: 'token:forker' },
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await ctx.callFork(forker, { source: 'shop/pr-142', name: 'dev' });

  const reader = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'read', on: { owners: [{ iss: 'host:test', sub: 'token:forker' }] } }],
  });

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls(reader);

    expect(found).not.toBeEmpty();

    return found;
  });

  expect(calls.map((each) => [each.procedure, each.imp, each.outcome])).toStrictEqual([
    ['imps.fork', 'shop/dev', 'ok'],
  ]);
});

test('it records a fork by its own ID when the caller does not wait for its end', async () => {
  const ctx = await setupTest();

  ctx.fake.hold('boot');

  await ctx.buildRawClient(TEST_TOKEN).imps.fork({ source: 'dev', name: 'copy' });

  const fork = await readImpByName(ctx.db, 'copy');

  invariant(fork?.owner);

  const reader = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'read', on: { owners: [fork.owner] } }],
  });

  const forks = await waitFor(async () => {
    const calls = await ctx.listCalls(reader);

    const found = calls.filter((each) => each.procedure === 'imps.fork');

    expect(found).not.toBeEmpty();

    return found;
  });

  expect(forks.map((each) => [each.imp, each.outcome])).toStrictEqual([['copy', 'ok']]);
});

test('it records a failed fork by its new name in the project of its source, not against an imp with no project of that name', async () => {
  const ctx = await setupTest();

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const forking = ctx.callFork(principal, { source: 'shop/missing', name: 'dev' });

  await expect(forking).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const root = buildMockPrincipal({ revokedBy: [] });

  const forks = await waitFor(async () => {
    const calls = await ctx.listCalls(root);

    const found = calls.filter((each) => each.procedure === 'imps.fork');

    expect(found).not.toBeEmpty();

    return found;
  });

  const named = await ctx.listCalls(root, { name: 'dev' });

  expect({
    forks: forks.map((each) => [each.imp, each.outcome]),
    named: named.map((each) => each.procedure),
  }).toStrictEqual({ forks: [['shop/dev', 'NOT_FOUND']], named: ['imps.create'] });
});

test('it gives the fork the labels that its source has once the fork gets its turn', async () => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(source.id, () => held.promise);
  const forking = ctx.callFork(principal, { source: 'shop/pr-142', name: 'pr-143' });

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(source.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, source.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: source.vcpus,
    httpPort: source.httpPort,
    labels: { tier: 'db' },
  });

  held.resolve();

  await holding;

  const fork = await forking;

  expect(fork.labels).toStrictEqual({ tier: 'db' });
});

test('it names the source as the caller did when it is removed while the fork waits for its turn', async () => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(source.id, () => held.promise);
  const removing = ctx.client.imps.remove({ name: source.id });

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(source.id)).toBe(2);
  });

  const forking = toSettledResult(ctx.client.imps.fork({ source: source.id, name: 'pr-143' }));

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(source.id)).toBe(3);
  });

  held.resolve();

  await holding;
  await removing;

  const result = await forking;

  expect(result).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'NOT_FOUND',
      data: { kind: 'imp', name: source.id },
    }),
  });
});

test('it hides a source that leaves the caller’s project while the fork waits for its turn, before the state of that source', async () => {
  const ctx = await setupTest();
  const source = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(source.id, () => held.promise);

  const forking = toSettledResult(
    ctx.callFork(principal, { source: 'shop/pr-142', name: 'pr-143' }),
  );

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(source.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, source.id, {
    cpu: source.cpu,
    vcpus: source.vcpus,
    httpPort: source.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const result = await forking;

  expect(result).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'NOT_FOUND',
      message: 'imp shop/pr-142 not found',
    }),
  });
});

test('it makes no fork for a token that is removed after the copy, and leaves the image as it was', async () => {
  const ctx = await setupTest();
  const token = await ctx.client.tokens.create({ name: 'builder', scope: 'manage' });

  // a use written at the later time would show in the image's row
  ctx.advance(60_000);

  const before = await ctx.db.selectFrom('artifacts').selectAll().execute();

  ctx.holdCreateOfFork(ctx.source.id);

  const forking = toSettledResult(
    ctx.buildClient(token.secret).imps.fork({ source: 'dev', name: 'copy' }),
  );

  await ctx.reachedCreate;

  await ctx.client.tokens.remove({ name: 'builder' });

  ctx.releaseCreate();

  const refused = await forking;

  await runArtifactRetention(ctx);

  const after = await ctx.db.selectFrom('artifacts').selectAll().execute();

  expect({ refused, after, names: await ctx.listNames() }).toStrictEqual({
    refused: { status: 'rejected', reason: expect.objectContaining({ code: 'UNAUTHORIZED' }) },
    after: before,
    names: ['dev'],
  });
});

test.each([
  { scope: 'manage', project: 'blog', code: 'NOT_FOUND' },
  { scope: 'read', project: 'shop', code: 'FORBIDDEN' },
] as const)(
  'it answers $code when the caller’s token may only $scope the project $project once the source is copied',
  async (row) => {
    const ctx = await setupTest();
    const source = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

    const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

    await writeTokenRecord(ctx.db, token, []);

    ctx.holdCreateOfFork(source.id);

    const forking = toSettledResult(
      ctx.callFork(buildMockPrincipal({ credentialId: token.id }), {
        source: source.id,
        name: 'pr-143',
      }),
    );

    await ctx.reachedCreate;
    await removeTokenRecord(ctx.db, token.id);

    await writeTokenRecord(
      ctx.db,
      { ...token, grants: [{ scope: row.scope, on: { projects: [row.project] } }] },
      [],
    );

    ctx.releaseCreate();

    const refused = await forking;
    const held = await ctx.listForkFiles();

    expect({ refused, held, names: await ctx.listNames() }).toStrictEqual({
      refused: { status: 'rejected', reason: expect.objectContaining({ code: row.code }) },
      held: [],
      names: ['dev', 'pr-142'],
    });
  },
);

test.each([
  {
    change: 'leaves the caller’s project',
    projects: ['shop'],
    placement: { project: 'blog' },
    code: 'NOT_FOUND',
  },
  {
    change: 'moves to another project of the caller',
    projects: ['shop', 'blog'],
    placement: { project: 'blog' },
    code: 'CONFLICT',
  },
  {
    change: 'takes other labels',
    projects: ['shop'],
    placement: { labels: { tier: 'db' } },
    code: 'CONFLICT',
  },
])('it answers $code when the source $change after the copy, and writes no imp', async (row) => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: row.projects } }],
  });

  ctx.holdCreateOfFork(source.id);

  const forking = toSettledResult(ctx.callFork(principal, { source: source.id, name: 'pr-143' }));

  await ctx.reachedCreate;

  await updateImpSettings(ctx.db, source.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: source.vcpus,
    httpPort: source.httpPort,
    ...row.placement,
  });

  const log = buildStatementLog(ctx.db);

  ctx.releaseCreate();

  const refused = await forking;
  const held = await ctx.listForkFiles();

  expect({
    refused,
    names: await ctx.listNames(),
    writes: log.readWriteTransaction('imps'),
    held,
  }).toStrictEqual({
    refused: { status: 'rejected', reason: expect.objectContaining({ code: row.code }) },
    names: ['dev', 'pr-142'],
    writes: [],
    held: [],
  });
});

test('it tells the caller about each secret that they may not give to the fork', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'marble', project: 'shop' });

  await ctx.client.secrets.add({ name: 'archive', kind: 'github', value: 'ghp_fixture' });
  await ctx.client.secrets.add({ name: 'publish', kind: 'npm', value: 'npm_fixture' });
  await ctx.client.grants.add({ name: 'shop/marble', secret: 'archive' });
  await ctx.client.grants.add({ name: 'shop/marble', secret: 'publish' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const fork = await ctx.callFork(principal, { source: 'shop/marble', name: 'granite' });
  const copied = await ctx.client.grants.list({ name: 'shop/granite' });

  expect({ left: fork.left, copied }).toStrictEqual({
    left: [
      { what: 'secret archive', why: 'not yours to give' },
      { what: 'secret publish', why: 'not yours to give' },
    ],
    copied: [],
  });
});

test.each(['token', 'oauth', 'service'] as const)(
  'it gives the fork each grant of its source when the caller, by %s, manages every imp',
  async (kind) => {
    const ctx = await setupTest();

    await ctx.client.secrets.add({ name: 'archive', kind: 'github', value: 'ghp_fixture' });
    await ctx.client.grants.add({ name: 'dev', secret: 'archive' });

    const principal = buildMockPrincipal({
      kind,
      revokedBy: [],
      grants: [{ scope: 'manage', on: 'all' }],
    });

    const fork = await ctx.callFork(principal, { source: 'dev', name: 'copy' });
    const copied = await listGrants(ctx, 'copy');

    expect({ left: fork.left, copied }).toStrictEqual({
      left: [],
      copied: [{ secret: 'archive', filter: null, scope: null }],
    });
  },
);

test('it copies no grant once the token of the call no longer manages every imp', async () => {
  const ctx = await setupTest();
  const source = await createReadyImp(ctx.client, { name: 'marble', project: 'shop' });

  await ctx.client.secrets.add({ name: 'archive', kind: 'github', value: 'ghp_fixture' });
  await ctx.client.grants.add({ name: source.id, secret: 'archive' });

  const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

  await writeTokenRecord(ctx.db, token, []);

  ctx.holdCreateOfFork(source.id);

  const forking = ctx.callFork(buildMockPrincipal({ credentialId: token.id }), {
    source: source.id,
    name: 'granite',
  });

  await ctx.reachedCreate;
  await removeTokenRecord(ctx.db, token.id);

  await writeTokenRecord(
    ctx.db,
    { ...token, grants: [{ scope: 'manage', on: { projects: ['shop'] } }] },
    [],
  );

  ctx.releaseCreate();

  const fork = await forking;
  const copied = await ctx.client.grants.list({ name: fork.id });

  expect({ copied, left: fork.left }).toStrictEqual({
    copied: [],
    left: [{ what: 'secret archive', why: 'not yours to give' }],
  });
});

// The last point of a fork races with the fork's answer, so it has a test of its own.
test.each([
  ...Array.from({ length: 37 }, (_, index) => ({ source: 'running', point: index + 1 }) as const),
  ...Array.from({ length: 35 }, (_, index) => ({ source: 'stopped', point: index + 1 }) as const),
])(
  'it leaves the $source source as it was, and a whole fork with its grants or none, when impd is killed at point $point',
  async (row) => {
    const trial = await runForkKillTrial(row);

    expect(trial).toStrictEqual({
      killed: true,
      points: row.point,
      source: row.source,
      sourceDisk: 'written in dev',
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

test.each(Array.from({ length: 54 }, (_, index) => index + 1))(
  'it leaves a sleeping source asleep or awake, and a whole fork with its grants or none, when impd is killed at point %d',
  async (point) => {
    const trial = await runForkKillTrial({ source: 'sleeping', point });

    expect(trial).toStrictEqual({
      killed: true,
      points: point,
      source: expect.toBeOneOf(['sleeping', 'running']),
      sourceDisk: 'written in dev',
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

test.each(Array.from({ length: 26 }, (_, index) => index + 1))(
  'it leaves a sleeping source asleep when impd is killed at point %d of a fork of its checkpoint',
  async (point) => {
    const trial = await runForkKillTrial({ source: 'sleeping', checkpoint: 'v1', point });

    expect(trial).toStrictEqual({
      killed: true,
      points: point,
      source: 'sleeping',
      sourceDisk: 'written in dev',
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
  { source: 'running', point: 38, left: 'running' },
  { source: 'stopped', point: 36, left: 'stopped' },
  { source: 'sleeping', point: 55, left: 'running' },
  { source: 'sleeping', checkpoint: 'v1', point: 27, left: 'sleeping' },
] as const)(
  'it keeps the finished fork when impd is killed at point $point, the last of a fork of a $source source',
  async (row) => {
    const trial = await runForkKillTrial(row);

    expect(trial).toStrictEqual({
      killed: true,
      points: row.point,
      source: row.left,
      sourceDisk: 'written in dev',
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
  const trial = await runForkKillTrial({ source: 'running', memory: true, point: 27 });

  expect(trial).toStrictEqual({
    killed: true,
    points: 27,
    source: 'running',
    sourceDisk: 'written in dev',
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

test.each(Array.from({ length: 26 }, (_, index) => index + 1))(
  'it leaves the source running, and a whole memory fork with its grants or none, when impd is killed at point %d',
  async (point) => {
    const trial = await runForkKillTrial({ source: 'running', memory: true, point });

    expect(trial).toStrictEqual({
      killed: true,
      points: point,
      source: 'running',
      sourceDisk: 'written in dev',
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
  { source: 'running', point: 39 },
  { source: 'running', memory: true, point: 28 },
  { source: 'stopped', point: 37 },
  { source: 'sleeping', point: 56 },
  { source: 'sleeping', checkpoint: 'v1', point: 28 },
] as const)('it never reaches a point $point in a fork of a $source source', async (row) => {
  const trial = await runForkKillTrial(row);

  expect({ killed: trial.killed, points: trial.points }).toStrictEqual({
    killed: false,
    points: row.point - 1,
  });
});
