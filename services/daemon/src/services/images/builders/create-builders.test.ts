import { expect, expectTypeOf, mock, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { buildStubGuest } from '@impz/testing/stand-in/images/build-stub-guest';
import {
  STUB_BUILDER_CONTAINER,
  buildStubImageBuilder,
} from '@impz/testing/stand-in/images/build-stub-image-builder';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { buildClaimToken } from '../../../core/claims/build-claim-token';
import { createClaims } from '../../../core/claims/create-claims';
import { listSlotLeases } from '../../../core/life/leases/list-slot-leases';
import { listImps, readImpById, readImpByName } from '../../../core/rows/list-imps';
import { toClaimKey } from '../../../core/rows/to-imp-claim';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import { createImageBuilders } from '../../../impd/create-image-builders';
import { makeBuilderExec } from '../../../impd/make-builder-exec';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { readBrokenInvariants } from '../../../test-utils/core/read-broken-invariants';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedImpClaim } from '../../../test-utils/platform/seed-imp-claim';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { createBuilderImage } from '../../../test-utils/services/create-builder-image';
import { makeStubEngineAnswer } from '../../../test-utils/services/make-stub-engine-answer';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { makeStubCommandAnswer } from '../../../test-utils/vm/make-stub-command-answer';
import { AgentWaitError } from '../../../vm/agent-client/agent-wait-error';
import { readGroupRecord } from '../../../vm/backends/firecracker/group-record';
import { countTreeBytes } from '../../../vm/storage/count-tree-bytes';
import { buildLimitRefusal } from '../rootfs/build-limit-refusal';
import { createTarStarter } from '../rootfs/create-tar-starter';
import { writeGuestTar } from '../rootfs/write-guest-tar';
import type { BuildersDeps } from './create-builders';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, options);

  const writeBuilderClaim = async (id: string, key: string) => {
    const token = buildClaimToken('images', key);
    const core = ctx.impd.tableCore;

    await ctx.imps.withImpId(id, async (held) => {
      invariant(held);

      const result = await core.transact((trx) =>
        core.imps.claimImp(trx, held, 'impd', {
          token,
          ownerMay: 'run',
          isHidden: true,
          refusal: buildRefused('PRECONDITION_FAILED', 'This imp is an image builder.'),
        }),
      );

      invariant(!isRefused(result));
    });

    return token;
  };

  const recoverBuilder = async (claims: ReturnType<typeof createClaims>, id: string) => {
    const recovery = claims.readRecovery('images');

    const [imp] = await ctx.impd.tableCore.readViewImps([id]);

    invariant(recovery && imp);

    await recovery.recover(imp, `builder/${id}`);
  };

  const openBuilderExec = makeBuilderExec({
    openGuest: ctx.impd.imps.openGuest,
    startTimer: startRealTimer,
  });

  return Object.assign(ctx, { writeBuilderClaim, recoverBuilder, openBuilderExec });
}

test('it gives a build a public builder of the build size', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: { build: { ...ctx.config.build, memoryMib: 512, diskBytes: 4 * 1024 ** 3 } },
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const builder = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    async () => {
      const imps = await listImps(ctx.db);

      return imps.find((imp) => imp.kind === 'builder');
    },
  );

  expect(builder).toMatchObject({
    kind: 'builder',
    name: expect.stringMatching(/^imp-build-[a-km-np-z2-9]{8}$/v),
    memoryMib: 512,
    diskBytes: 4 * 1024 ** 3,
  });
});

test('it holds the public egress policy for the builder while the build runs', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const policy = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    async () => {
      const [builder] = await listImps(ctx.db);

      invariant(builder);

      return ctx.impd.policies.readPolicy(builder.id);
    },
  );

  expect(policy).toStrictEqual({ mode: 'public', allow: [] });
});

test('it removes the builder and its egress policy when the build ends', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  await builders.withBuilder({ signal: new AbortController().signal, imageName: 'box' }, () =>
    Promise.resolve(),
  );

  const imps = await listImps(ctx.db);
  const policies = await runSql(ctx.db, 'SELECT imp_id FROM egress_policies');

  expect(imps).toStrictEqual([]);
  expect(policies).toStrictEqual([]);
});

test('it adds the builder image before the builder starts', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));
  const ensured: string[] = [];

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      const builderImage = await createBuilderImage({
        db: ctx.db,
        dataDir: ctx.dataDir,
        ref: ctx.config.build.image,
      });

      ensured.push(builderImage.name);

      return null;
    },
  });

  await builders.withBuilder({ signal: new AbortController().signal, imageName: 'box' }, () =>
    Promise.resolve(),
  );

  expect(ensured).toStrictEqual(['imp-builder']);
});

test('it asks the builder engine again, a poll later, until it answers, then runs the build', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(makeStubEngineAnswer({ refusals: 1, answer: { stdout: 'ok' } }));
  const clock = createFakeClock();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(clock),
  });

  const ran = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    async (exec) => {
      const answered = await exec(['echo'], { signal: new AbortController().signal });

      return answered.stdout;
    },
  );

  expect(ran).toBe('ok');
  expect(clock.delays).toStrictEqual([500]);

  expect(guest.runs.map((run) => run.argv.join(' '))).toStrictEqual([
    'docker info --format {{.ServerVersion}}',
    'docker info --format {{.ServerVersion}}',
    'echo',
  ]);
});

test('it logs the time its builder took to answer, on its clock', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();
  const guest = buildStubGuest(makeStubEngineAnswer({ refusals: 1, answer: { stdout: 'ok' } }));
  const clock = createFakeClock();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(clock),
    pickBuilderName: () => 'imp-build-timed',
  });

  await builders.withBuilder({ signal: new AbortController().signal, imageName: 'box' }, () =>
    Promise.resolve(),
  );

  expect(logs).toContain(
    'INFO impd.image imp=imp-build-timed image build: the builder is ready in 500ms',
  );
});

test('it names each builder with its name picker', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    pickBuilderName: () => 'imp-build-picked',
  });

  const name = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    (_exec, builder) => Promise.resolve(builder),
  );

  expect(name).toBe('imp-build-picked');
});

test('it writes the test registry into the builder, once its engine answers and before the build runs', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    testRegistry: {
      name: 'registry.example.test',
      address: '10.200.0.1',
      port: 5443,
      readCA: () =>
        Promise.resolve('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'),
    },
  });

  await builders.withBuilder({ signal: new AbortController().signal, imageName: 'box' }, (exec) =>
    exec(['echo'], { signal: new AbortController().signal }),
  );

  expect(guest.runs.map((run) => run.argv)).toStrictEqual([
    ['docker', 'info', '--format', '{{.ServerVersion}}'],
    [
      'sh',
      '-c',
      [
        'set -e',
        'mkdir -p "/etc/docker/certs.d/$1:$2"',
        'printf "%s" "$3" > "/etc/docker/certs.d/$1:$2/ca.crt"',
        String.raw`printf "%s %s\n" "$4" "$1" >> /etc/hosts`,
      ].join('\n'),
      'sh',
      'registry.example.test',
      '5443',
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      '10.200.0.1',
    ],
    ['echo'],
  ]);
});

test('it fails the build when the builder refuses the test registry, and removes the builder', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(
    makeStubCommandAnswer({ sh: { code: 1, stderr: 'sh: read-only file system' } }, {}),
  );

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    testRegistry: {
      name: 'registry.example.test',
      address: '10.200.0.1',
      port: 5443,
      readCA: () =>
        Promise.resolve('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'),
    },
  });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).rejects.toStrictEqual(
    new Error(
      'writing the test registry registry.example.test into the builder: sh: read-only file system',
    ),
  );

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('it fails the build when the builder engine does not answer in 60 s, and removes the builder', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ code: 1, stderr: 'Cannot connect to the Docker daemon' }));
  const clock = createFakeClock();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(clock),
  });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).rejects.toThrowWithMessage(
    Error,
    "the builder's engine did not answer in 60 s: Cannot connect to the Docker daemon",
  );

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('it asks the builder engine again when the agent sends no exec start in time', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const opens = buildStubAnswerQueue([
    () =>
      Promise.reject(
        new AgentWaitError('agent at builder.sock sent no exec start within 10000 ms'),
      ),
    guest.open,
    guest.open,
  ]);

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => opens.next()(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(createFakeClock()),
  });

  const built = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  expect(built).toBe('built');
});

test('it fails the build in 60 s when the agent never sends an exec start', async () => {
  const ctx = await setupTest();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: () =>
        Promise.reject(
          new AgentWaitError('agent at builder.sock sent no exec start within 10000 ms'),
        ),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(createFakeClock()),
  });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).rejects.toThrowWithMessage(
    Error,
    "the builder's engine did not answer in 60 s: agent at builder.sock sent no exec start within 10000 ms",
  );
});

test('it names the time the engine wait took when each exec start stalls past the 60 s', async () => {
  const ctx = await setupTest();

  const clock = createFakeClock();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: () => {
        clock.advance(25_000);

        return Promise.reject(
          new AgentWaitError('agent at builder.sock sent no exec start within 25000 ms'),
        );
      },
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(clock),
  });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).rejects.toThrowWithMessage(
    Error,
    "the builder's engine did not answer in 76 s: agent at builder.sock sent no exec start within 25000 ms",
  );
});

test('it fails the build at once with the error of an exec open that is no late answer', async () => {
  const ctx = await setupTest();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: () => Promise.reject(new Error('imp imp-build-a is in error')),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(createFakeClock()),
  });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).rejects.toThrowWithMessage(Error, 'imp imp-build-a is in error');
});

test("it gives the tail of the builder engine's log when the engine does not answer in 60 s", async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(
    makeStubCommandAnswer(
      { tail: { stdout: 'level=info msg="Starting up"\nlevel=fatal msg="no overlay support"\n' } },
      { code: 1, stderr: 'Cannot connect to the Docker daemon' },
    ),
  );

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    clock: buildAdvancingClock(createFakeClock()),
  });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).rejects.toThrowWithMessage(
    Error,
    [
      "the builder's engine did not answer in 60 s: Cannot connect to the Docker daemon",
      'the last lines of /var/log/imp/docker.log:',
      'level=info msg="Starting up"',
      'level=fatal msg="no overlay support"',
    ].join('\n'),
  );
});

test('it removes the builder of a failed build and rethrows the build error', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.reject(new Error('the build failed')),
  );

  await expect(building).rejects.toThrowWithMessage(Error, 'the build failed');

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('it removes the builders a stopped impd left, and never a user imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'imp-build-left', image: 'base', kind: 'builder' });
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.restartImpd();

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => imp.name)).toStrictEqual(['dev']);
});

test('it keeps the build of a builder that survives its removal, and logs the survivor', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));
  const timers = createFakeClock();
  const logs = captureImpdLogs();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    startTimer: timers.schedule,
    pickBuilderName: () => 'imp-build-survivor',
  });

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  const built = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  const survivors = await listImps(ctx.db);

  expect(logs).toContainEqual(
    expect.stringMatching(/imp\.remove.*parked: stop: firecracker \d+ survived SIGKILL$/v),
  );

  expect(built).toBe('built');
  expect(survivors.map((imp) => imp.kind)).toStrictEqual(['builder']);
  expect(timers.countPending()).toBe(1);
  expect(readNextDelayMs(timers)).toBe(30_000);

  expect(logs).toContainEqual(
    expect.stringMatching(
      /^ERROR impd\.image imp=imp-build-survivor image build: the builder survives its removal, tried again every 30 s: The removal needs recovery before it can finish\.$/v,
    ),
  );
});

test('it removes a builder that survived its removal on a later retry', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));
  const timers = createFakeClock();
  const logs = captureImpdLogs();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    startTimer: timers.schedule,
    pickBuilderName: () => 'imp-build-survivor',
  });

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await builders.withBuilder({ signal: new AbortController().signal, imageName: 'box' }, () =>
    Promise.resolve(),
  );

  const survivors = await listImps(ctx.db);

  ctx.advance(60_000);

  await waitFor(async () => {
    const listed = await listImps(ctx.db);

    expect(listed).toBeEmpty();
  });

  fireNextTimer(timers);

  await waitFor(() => {
    expect(logs).toContain(
      'INFO impd.image imp=imp-build-survivor image build: removed the builder',
    );
  });

  const imps = await listImps(ctx.db);

  expect(survivors.map((imp) => imp.kind)).toStrictEqual(['builder']);
  expect(imps).toStrictEqual([]);
});

test('it retries the removal of a leftover builder that survives it at start', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));
  const timers = createFakeClock();
  const logs = captureImpdLogs();
  const claims = createClaims();

  createImageBuilders({
    openClaims: claims.openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: () => Promise.resolve(null),
    startTimer: timers.schedule,
  });

  await ctx.createTestImage('base');

  const builder = await ctx.impd.imps.createImp({
    name: 'imp-build-left',
    image: 'base',
    kind: 'builder',
  });

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await ctx.recoverBuilder(claims, builder.id);

  fireNextTimer(timers);

  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
    expect(readNextDelayMs(timers)).toBe(30_000);
  });

  ctx.advance(60_000);

  await waitFor(async () => {
    const listed = await listImps(ctx.db);

    expect(listed).toBeEmpty();
  });

  fireNextTimer(timers);

  await waitFor(() => {
    expect(logs).toContain('INFO impd.image imp=imp-build-left image build: removed the builder');
  });

  const imps = await listImps(ctx.db);

  const errors = logs.filter((line) =>
    line.startsWith('ERROR impd.image imp=imp-build-left image build: the builder survives'),
  );

  expect(imps).toStrictEqual([]);
  expect(errors).toHaveLength(2);
});

test('it never removes a user imp that took the id of a removed builder on a retry', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));
  const timers = createFakeClock();
  const logs = captureImpdLogs();
  const claims = createClaims();

  createImageBuilders({
    openClaims: claims.openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: () => Promise.resolve(null),
    startTimer: timers.schedule,
  });

  await ctx.createTestImage('base');

  const builder = await ctx.impd.imps.createImp({
    name: 'imp-build-left',
    image: 'base',
    kind: 'builder',
  });

  const record = await readImpByName(ctx.db, builder.name);

  invariant(record);

  const id = record.id;

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await ctx.recoverBuilder(claims, id);

  ctx.advance(60_000);

  await waitFor(async () => {
    const listed = await listImps(ctx.db);

    expect(listed).toBeEmpty();
  });

  await ctx.impd.imps.createImp({ id, name: 'mine', image: 'base' });

  fireNextTimer(timers);

  await waitFor(() => {
    expect(logs).toContain(
      'INFO impd.image imp=imp-build-left image build: stopped retrying removal after the builder claim ended or changed',
    );
  });

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => [imp.id, imp.name, imp.kind])).toStrictEqual([[id, 'mine', 'user']]);
});

test('it ends an export over its file limit and removes its builder, with no client cancel', async () => {
  const ctx = await setupTest();
  const tree = await mkdtemp(join(tmpdir(), 'builder-stall-'));

  onTestFinished(() => rm(tree, { recursive: true, force: true }));

  const parents = Array.from({ length: 20 }, (_, index) => `d${String(index)}`).join('/');

  await mkdir(join(tree, 'tree', parents), { recursive: true });
  await writeFile(join(tree, 'tree', parents, 'f'), 'x');
  await mkdir(join(tree, 'root'));

  const deep = Bun.spawnSync(['tar', '-C', join(tree, 'tree'), '-c', '.']);

  const engine = buildStubImageBuilder({
    exported: [deep.stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    isExportStalled: true,
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => engine.guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const exporting = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    (exec) =>
      writeGuestTar({
        run: runCommand,
        exec,
        tarPath: join(tree, 'root.tar'),
        limits: { maxBytes: 1024 ** 3, maxFiles: 1 },
        signal: new AbortController().signal,
        startTar: createTarStarter(Bun.spawn),
        startTimer: startRealTimer,
        countTreeBytes,
      }),
  );

  await expect(exporting).resolves.toStrictEqual(buildLimitRefusal('files', 1));

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('it ends an export stopped while its exec opens, closes the exec and removes its builder', async () => {
  const ctx = await setupTest();
  const tree = await mkdtemp(join(tmpdir(), 'builder-open-'));

  onTestFinished(() => rm(tree, { recursive: true, force: true }));

  await mkdir(join(tree, 'root'));

  const engine = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    isExportStalled: true,
  });

  const timers = createFakeClock();
  const exportOpen = Promise.withResolvers<void>();
  const reached = { isExportOpening: false };

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: async (_name, request) => {
        if (request.argv[1] === 'export') {
          reached.isExportOpening = true;

          await exportOpen.promise;
        }

        return engine.guest.open(request);
      },
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const exporting = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    (exec) =>
      writeGuestTar({
        run: runCommand,
        exec,
        tarPath: join(tree, 'root.tar'),
        limits: { maxBytes: 1024 ** 3, maxFiles: 1000 },
        signal: new AbortController().signal,
        grow: () => Promise.resolve(),
        startTimer: timers.schedule,
        startTar: createTarStarter(Bun.spawn),
        countTreeBytes,
      }),
  );

  await waitFor(() => {
    expect(reached.isExportOpening).toBeTrue();
  });

  fireNextTimer(timers);

  exportOpen.resolve();

  await expect(exporting).rejects.toThrowWithMessage(
    Error,
    'docker export in the builder sent nothing in 120 s',
  );

  const imps = await listImps(ctx.db);

  expect(engine.guest.runs.at(-1)).toMatchObject({
    argv: ['docker', 'export', STUB_BUILDER_CONTAINER],
    closed: true,
  });

  expect(imps).toStrictEqual([]);
});

test('it answers NOT_FOUND for an exec in a builder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const builder = await ctx.impd.imps.createImp({
    name: 'imp-build-x',
    image: 'base',
    kind: 'builder',
  });

  const opening = ctx.impd.imps.openExec('imp-build-x', { argv: ['sh'], tty: false });

  await expect(opening).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: `imp ${builder.id} not found`,
  });
});

test('it leaves the imp that holds a name a builder create fails on', async () => {
  const ctx = await setupTest();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: { ...ctx.impd.imps, openBuilderExec: ctx.openBuilderExec },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    pickBuilderName: () => 'imp-build-taken',
  });

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'imp-build-taken', image: 'base' });

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).resolves.toMatchObject({ code: 'CONFLICT' });

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => [imp.name, imp.kind])).toStrictEqual([['imp-build-taken', 'user']]);
});

test('it makes a builder with one stored create that no caller sees', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const during = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    async (_exec, name) => ({
      builder: await readImpByName(ctx.db, name),
      creates: await readOperationsOfKind(ctx.db, 'imp.new'),
      listed: await ctx.client.operations.list(),
    }),
  );

  invariant(!isRefused(during));

  const [create] = during.creates;

  invariant(create && during.builder);

  expect({
    creates: during.creates.map((entry) => [entry.targetId, entry.state]),
    claim: toClaimKey(during.builder.claim),
    listed: during.listed,
  }).toStrictEqual({
    creates: [[during.builder.id, 'succeeded']],
    claim: { feature: 'images', key: `builder/${during.builder.id}` },
    listed: [],
  });

  await expect(ctx.client.operations.get({ id: create.id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it ends the helper when the client leaves while its disk is copied', async () => {
  const copying = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      copying.resolve();

      await release.promise;
      await copyFile(source, target);
    },
  });

  const client = new AbortController();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: { ...ctx.impd.imps, openBuilderExec: ctx.openBuilderExec },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const building = toSettledResult(
    builders.withBuilder({ signal: client.signal, imageName: 'box' }, () =>
      Promise.resolve('built'),
    ),
  );

  await copying.promise;

  client.abort(new Error('the client went'));
  release.resolve();

  const ended = await building;
  const imps = await listImps(ctx.db);
  const [create] = await readOperationsOfKind(ctx.db, 'imp.new');
  const broken = await readBrokenInvariants(ctx, true);

  invariant(typeof create?.targetId === 'string');

  expect({
    ended,
    create: create.state,
    imps,
    disk: existsSync(ctx.storage.resolveImpPaths(create.targetId).disk),
    broken,
  }).toStrictEqual({
    ended: { status: 'rejected', reason: new Error('the client went') },
    create: 'cancelled',
    imps: [],
    disk: false,
    broken: [],
  });
});

test('it ends the helper when the client leaves while the helper boots', async () => {
  const ctx = await setupTest();

  const client = new AbortController();

  const guest = buildStubGuest(() => ({ stdout: 'ok' }));

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const held = ctx.fake.hold('boot');
  const work = mock(() => Promise.resolve('built'));

  const building = toSettledResult(
    builders.withBuilder({ signal: client.signal, imageName: 'box' }, work),
  );

  await held.reached;

  const during = await listImps(ctx.db);

  client.abort(new Error('the client went'));
  held.release();

  const ended = await building;
  const imps = await listImps(ctx.db);
  const creates = await readOperationsOfKind(ctx.db, 'imp.new');
  const broken = await readBrokenInvariants(ctx, true);

  expect({
    during: during.map((imp) => imp.state),
    ended,
    creates: creates.map((create) => create.state),
    imps,
    vms: ctx.fake.alive.size,
    runs: guest.runs,
    broken,
  }).toStrictEqual({
    during: ['creating'],
    ended: { status: 'rejected', reason: new Error('the client went') },
    creates: ['cancelled'],
    imps: [],
    vms: 0,
    runs: [],
    broken: [],
  });

  expect(work).not.toHaveBeenCalled();
});

test('it ends the helper when the client leaves too late to cancel its create', async () => {
  const client = new AbortController();

  const lastStep = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'imp.new', name: 'finish', state: 'running' },
    pauseAfterCommit: () => {
      client.abort(new Error('the client went'));

      return Promise.resolve();
    },
  });

  const ctx = await setupTest({ wrapDatabase: lastStep.wrap });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: { ...ctx.impd.imps, openBuilderExec: ctx.openBuilderExec },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const ended = await toSettledResult(
    builders.withBuilder({ signal: client.signal, imageName: 'box' }, () =>
      Promise.resolve('built'),
    ),
  );

  const imps = await listImps(ctx.db);
  const creates = await readOperationsOfKind(ctx.db, 'imp.new');

  expect({
    ended,
    creates: creates.map((create) => create.state),
    imps,
    vms: ctx.fake.alive.size,
  }).toStrictEqual({
    ended: { status: 'rejected', reason: new Error('the client went') },
    creates: ['succeeded'],
    imps: [],
    vms: 0,
  });
});

test('it ends the helper when the client leaves while Docker starts in it', async () => {
  const ctx = await setupTest();

  const client = new AbortController();

  const asked = Promise.withResolvers<void>();

  const guest = buildStubGuest(() => {
    asked.resolve();

    return { stall: true };
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: {
      ...ctx.impd.imps,
      openBuilderExec: (_name, request) => guest.open(request),
    },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const building = toSettledResult(
    builders.withBuilder({ signal: client.signal, imageName: 'box' }, () =>
      Promise.resolve('built'),
    ),
  );

  await asked.promise;

  client.abort(new Error('the client went'));

  const ended = await building;
  const imps = await listImps(ctx.db);

  expect({ ended, imps, vms: ctx.fake.alive.size }).toStrictEqual({
    ended: { status: 'rejected', reason: new Error('the client went') },
    imps: [],
    vms: 0,
  });

  expect(guest.runs).toMatchObject([{ closed: true }]);
});

test('it gives the caller the whole refusal of a builder that finds no memory, and leaves no imp', async () => {
  const ctx = await setupTest({
    env: { IMP_RAM_BUDGET_MIB: '256', IMP_BUILD_MEMORY_MIB: '512' },
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: { ...ctx.impd.imps, openBuilderExec: ctx.openBuilderExec },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
  });

  const answer = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  expect(answer).toMatchObject({
    kind: 'refused',
    code: 'RAM_BUDGET_EXCEEDED',
    data: { budgetMib: 256, usedMib: 0, requestedMib: 512 },
  });

  const imps = await listImps(ctx.db);
  const leases = await listSlotLeases(ctx.db);
  const broken = await readBrokenInvariants(ctx, true);
  const [create] = await readOperationsOfKind(ctx.db, 'imp.new');

  invariant(typeof create?.targetId === 'string');

  const disk = existsSync(ctx.storage.resolveImpPaths(create.targetId).disk);

  expect({ imps, leases, disk, broken }).toStrictEqual({
    imps: [],
    leases: [],
    disk: false,
    broken: [],
  });
});

test('it says why a builder whose create could not end is parked', async () => {
  const ctx = await setupTest();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: { ...ctx.impd.imps, openBuilderExec: ctx.openBuilderExec },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },

    // the retry of the removal never comes, which on a real timer would log into a later test
    startTimer: createFakeClock().schedule,
  });

  // each run of the last step fails at its commit, and leaves the create open
  await runSql(
    ctx.db,
    "CREATE TRIGGER refuse_end BEFORE UPDATE OF state ON operation_steps WHEN NEW.name = 'finish' AND NEW.state = 'succeeded' BEGIN SELECT RAISE(ABORT, 'no end'); END",
  );

  const answer = await builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  expect(answer).toMatchObject({
    kind: 'refused',
    code: 'SERVICE_UNAVAILABLE',
    message: expect.stringMatching(/^the create is parked: finish: .*no end/v),
  });
});

test.each([
  { kind: 'imp.new', name: 'disk', state: 'queued', moment: 'after-commit' },
  { kind: 'imp.new', name: 'disk', state: 'succeeded', moment: 'before-commit' },
  { kind: 'imp.new', name: 'disk', state: 'succeeded', moment: 'after-commit' },
  { kind: 'imp.new', name: 'boot', state: 'running', moment: 'after-commit' },
  { kind: 'vm.boot', name: 'launch', state: 'succeeded', moment: 'after-commit' },
  { kind: 'imp.new', name: 'finish', state: 'running', moment: 'after-commit' },
  { kind: 'imp.new', name: 'finish', state: 'succeeded', moment: 'after-commit' },
] as const)(
  'it removes a builder cut $moment of $kind $name as $state, and keeps a user imp of the same name',
  async (row) => {
    const cut = buildOperationKiller({
      moment: row.moment,

      // the first is the create of the user's imp, which has the same steps
      stopAt: 2,
      step: { kind: row.kind, name: row.name, state: row.state },
    });

    const ctx = await setupTest({ wrapDatabase: cut.wrap });

    await ctx.createTestImage('base');

    const twin = await ctx.imps.createImp({
      name: 'imp-build-twin',
      project: 'garden',
      image: 'base',
    });

    const builders = createImageBuilders({
      openClaims: createClaims().openClaims,
      config: ctx.config,
      db: ctx.db,
      images: ctx.impd.images,
      creates: ctx.impd.governed.creates,
      stopping: ctx.impd.stopping,
      imps: { ...ctx.impd.imps, openBuilderExec: ctx.openBuilderExec },
      ensureImage: async () => {
        await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

        return null;
      },
      pickBuilderName: () => 'imp-build-twin',
    });

    const building = builders.withBuilder(
      { signal: new AbortController().signal, imageName: 'box' },
      () => Promise.resolve('built'),
    );

    ignoreRejection(building, 'the kill cuts the build');

    await cut.stopped;

    const atCut = await listImps(ctx.db);

    await ctx.restartImpd();

    await waitFor(async () => {
      const imps = await listImps(ctx.db);
      const leases = await listSlotLeases(ctx.db);

      expect([imps.map((imp) => imp.id), leases.map((lease) => lease.impId)]).toStrictEqual([
        [twin.id],
        [twin.id],
      ]);
    });

    const left = atCut.find((imp) => imp.id !== twin.id);

    invariant(left);

    const creates = await readOperationsOfKind(ctx.db, 'imp.new');
    const broken = await readBrokenInvariants(ctx, true);

    expect({
      name: left.name,
      isHidden: left.claim?.isHidden,
      creates: creates.map((create) => [create.targetId, create.state]),
      disk: existsSync(ctx.storage.resolveImpPaths(left.id).disk),
      broken,
    }).toStrictEqual({
      name: 'imp-build-twin',
      isHidden: true,
      creates: [
        [twin.id, 'succeeded'],
        [left.id, 'succeeded'],
      ],
      disk: false,
      broken: [],
    });
  },
);

test('it removes the builder of a failed boot once its VM can be stopped', async () => {
  const ctx = await setupTest();

  const timers = createFakeClock();

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: { ...ctx.impd.imps, openBuilderExec: ctx.openBuilderExec },
    ensureImage: async () => {
      await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

      return null;
    },
    startTimer: timers.schedule,
  });

  ctx.fake.hooks.onUp = (vm) => {
    const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, vm.impId));

    invariant(group?.vmm);

    ctx.fake.setOwner(group.vmm.pid, { uid: null, cgroup: null });

    return Promise.reject(new Error('the guest could not start'));
  };

  const building = builders.withBuilder(
    { signal: new AbortController().signal, imageName: 'box' },
    () => Promise.resolve('built'),
  );

  await expect(building).rejects.toThrow();

  const stuck = await listImps(ctx.db);

  const parked = ctx.impd.governed.operations.listParked();
  const [pid] = [...ctx.fake.alive];

  invariant(pid !== undefined);

  ctx.fake.setOwner(pid, { uid: process.getuid?.() ?? 0, cgroup: null });

  await ctx.imps.retryParked(new AbortController().signal);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toBeEmpty();
  });

  fireNextTimer(timers);

  await waitFor(async () => {
    const imps = await listImps(ctx.db);

    expect(imps).toBeEmpty();
  });

  expect({
    stuck: stuck.map((imp) => toClaimKey(imp.claim)?.feature),
    parked: parked.map((entry) => entry.kind),
    alive: ctx.fake.alive.size,
  }).toStrictEqual({ stuck: ['images'], parked: ['vm.boot'], alive: 0 });
});

test('it recovers claimed builders at startup and leaves other imps and their image', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const legacy = await ctx.imps.createImp({
    name: 'imp-build-old',
    image: 'base',
    kind: 'builder',
  });

  const helper = await ctx.imps.createImp({
    name: 'helper',
    image: 'base',
    policy: { mode: 'public', allow: [] },
  });

  const user = await ctx.imps.createImp({ name: 'imp-build-user', image: 'base' });
  const moving = await ctx.imps.createImp({ name: 'moving', image: 'base', kind: 'builder' });

  await ctx.writeBuilderClaim(helper.id, 'leaving/t1');

  await seedImpClaim(ctx, moving.id);

  const legacyDisk = ctx.storage.resolveImpPaths(legacy.id).disk;
  const helperDisk = ctx.storage.resolveImpPaths(helper.id).disk;
  const userDisk = ctx.storage.resolveImpPaths(user.id).disk;

  const before = {
    legacyDisk: existsSync(legacyDisk),
    helperDisk: existsSync(helperDisk),
    helperLease: await ctx.imps.guestNetwork.readImpLease(helper.id),
    helperPolicy: await ctx.impd.policies.readPolicy(helper.id),
  };

  await ctx.restartImpd();

  await waitFor(async () => {
    const lease = await ctx.imps.guestNetwork.readImpLease(helper.id);

    expect(lease).toBeNull();
  });

  const imps = await listImps(ctx.db);
  const image = await ctx.impd.images.readImage('base');

  expect({
    before,
    ids: imps.map((imp) => imp.id).toSorted(),
    legacyDisk: existsSync(legacyDisk),
    helperDisk: existsSync(helperDisk),
    userDisk: existsSync(userDisk),
    helperPolicies: await runSql(ctx.db, 'SELECT mode FROM egress_policies WHERE imp_id = ?', [
      helper.id,
    ]),
    image: image?.name,
  }).toStrictEqual({
    before: {
      legacyDisk: true,
      helperDisk: true,
      helperLease: expect.objectContaining({ impId: helper.id }),
      helperPolicy: { mode: 'public', allow: [] },
    },
    ids: [user.id, moving.id].toSorted(),
    legacyDisk: false,
    helperDisk: false,
    userDisk: true,
    helperPolicies: [],
    image: 'base',
  });
});

test.each([
  { moment: 'before-commit', states: [] },
  { moment: 'after-commit', states: ['queued'] },
] as const)('it settles one removal on restart after the $moment cut', async (scenario) => {
  const cut = buildOperationKiller({
    step: { kind: 'imp.remove', name: 'stop', state: 'queued' },
    moment: scenario.moment,
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'helper', image: 'base' });
  const token = await ctx.writeBuilderClaim(imp.id, 'interrupted');

  const disk = ctx.storage.resolveImpPaths(imp.id).disk;
  const removal = ctx.imps.destroyImpId(imp.id, token);

  ignoreRejection(removal, 'the restarted daemon settles the cut removal');

  await Promise.race([cut.stopped, removal]);

  const atCut = await readOperationsOfKind(ctx.db, 'imp.remove');

  expect(atCut.map((work) => work.state)).toStrictEqual([...scenario.states]);

  await ctx.restartImpd();

  await waitFor(async () => {
    const work = await readOperationsOfKind(ctx.db, 'imp.remove');

    expect(work.map((entry) => [entry.id, entry.targetId, entry.state])).toStrictEqual([
      [atCut[0]?.id ?? expect.any(String), imp.id, 'succeeded'],
    ]);
  });

  const row = await readImpById(ctx.db, imp.id);

  expect({ row, disk: existsSync(disk) }).toStrictEqual({ row: undefined, disk: false });
});

test('it keeps a claimed builder whose work is still open at startup', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'helper', kind: 'builder', image: 'base' });

  const work = await seedOperation(ctx.db, {
    kind: 'test.builder-work',
    params: null,
    targetId: imp.id,
    state: 'queued',
    nowMs: ctx.now(),
  });

  await ctx.restartImpd();

  const parked = ctx.impd.governed.operations.listParked();

  const current = await readImpById(ctx.db, imp.id);
  const removals = await readOperationsOfKind(ctx.db, 'imp.remove');

  expect({ work: parked.map((entry) => entry.id), imp: current?.id, removals }).toStrictEqual({
    work: [work],
    imp: imp.id,
    removals: [],
  });

  expect(ctx.logs).not.toContainEqual(expect.stringContaining('a stopped impd left'));
});

test.each([
  {
    replacement: 'an unclaimed user imp',
    prepare: () => Promise.resolve(),
  },
  {
    replacement: 'an imp with a different claim',
    prepare: async (ctx: Awaited<ReturnType<typeof setupTest>>, id: string) => {
      await ctx.writeBuilderClaim(id, 'replacement');
    },
  },
  {
    replacement: 'a moving user imp',
    prepare: async (ctx: Awaited<ReturnType<typeof setupTest>>, id: string) => {
      await updateImpMove(ctx.db, id, 'sending');
    },
  },
  {
    replacement: 'a user imp with parked work',
    prepare: async (ctx: Awaited<ReturnType<typeof setupTest>>, id: string) => {
      const work = await seedOperation(ctx.db, {
        kind: 'test.replacement-work',
        params: null,
        targetId: id,
        state: 'queued',
        nowMs: ctx.now(),
      });

      await ctx.impd.governed.operations.run(work);

      invariant(ctx.impd.governed.operations.readParked(work) !== null);
    },
  },
])('it ends a recovery retry when $replacement reuses the builder ID', async (scenario) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'helper', image: 'base' });
  const token = await ctx.writeBuilderClaim(imp.id, 'retry');

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await ctx.restartImpd();

  const parked = ctx.impd.governed.operations.listParked();

  expect(parked.map((entry) => entry.kind)).toStrictEqual(['imp.remove']);

  await expect(ctx.imps.destroyImpId(imp.id, token)).rejects.toMatchObject({
    code: 'PARKED',
  });

  const readFailures = () =>
    ctx.logs.filter((line) =>
      line.includes('imp=helper image build: the builder survives its removal'),
    );

  ctx.advance(30_000);

  await waitFor(() => {
    expect(readFailures()).toHaveLength(2);
  });

  await ctx.imps.retryParked(new AbortController().signal);
  await ctx.imps.createImp({ id: imp.id, name: 'mine', image: 'base' });
  await scenario.prepare(ctx, imp.id);

  const logCount = ctx.logs.length;

  ctx.advance(30_000);

  await waitFor(() => {
    expect(ctx.logs.slice(logCount)).toContainEqual(
      expect.stringContaining('imp=helper image build:'),
    );
  });

  const replacement = await readImpById(ctx.db, imp.id);
  const removals = await readOperationsOfKind(ctx.db, 'imp.remove');

  expect({ name: replacement?.name, removals: removals.map((entry) => entry.state) }).toStrictEqual(
    {
      name: 'mine',
      removals: ['succeeded'],
    },
  );

  expect(readFailures()).toHaveLength(2);

  expect(ctx.logs).toContainEqual(
    expect.stringContaining(
      'imp=helper image build: stopped retrying removal after the builder claim ended or changed',
    ),
  );

  expect(ctx.logs).not.toContainEqual(
    expect.stringContaining('imp=helper image build: removed the builder'),
  );
});

test('it queues no retry when shutdown begins during a failing removal retry', async () => {
  const ctx = await setupTest();

  const timers = createFakeClock();

  const stopping = new AbortController();

  const destroyImpId = mock(ctx.impd.imps.destroyImpId);

  destroyImpId.mockImplementationOnce(() => Promise.reject(new Error('temporarily unavailable')));

  const claims = createClaims();

  createImageBuilders({
    openClaims: claims.openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    imps: { destroyImpId, openBuilderExec: ctx.openBuilderExec },
    ensureImage: () => Promise.resolve(null),
    startTimer: timers.schedule,
    stopping: stopping.signal,
  });

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'imp-build-left', image: 'base', kind: 'builder' });

  await ctx.recoverBuilder(claims, imp.id);

  const gate = ctx.fake.hold('stop');

  onTestFinished(gate.release);

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  fireNextTimer(timers);

  await gate.reached;

  stopping.abort();
  gate.release();

  await expect(ctx.imps.withImpId(imp.id, () => Promise.resolve())).rejects.toMatchObject({
    code: 'PARKED',
  });

  await setImmediate();

  expect(timers.countPending()).toBe(0);
});

test('it drops a removal retry that comes due after its impd stops', async () => {
  const ctx = await setupTest();

  const startTimer = mock(ctx.clock.schedule);
  const destroyImpId = mock(ctx.impd.imps.destroyImpId);
  const claims = createClaims();

  createImageBuilders({
    openClaims: claims.openClaims,
    config: ctx.config,
    db: ctx.db,
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    imps: { destroyImpId, openBuilderExec: ctx.openBuilderExec },
    ensureImage: () => Promise.resolve(null),
    startTimer,
  });

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'imp-build-late', image: 'base', kind: 'builder' });

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await ctx.recoverBuilder(claims, imp.id);

  expect(startTimer.mock.calls.map(([, durationMs]) => durationMs)).toStrictEqual([30_000]);

  await ctx.impd.shutdown({ sleepImps: false, deadlineMs: 0 });

  ctx.advance(30_000);

  expect(destroyImpId).toHaveBeenCalledTimes(1);
});

test('it requires a stop signal for every builder', () => {
  expectTypeOf<Omit<BuildersDeps, 'stopping'>>().not.toExtend<BuildersDeps>();
});

test('it hides a claimed helper from callers and requires its token for guest use and removal', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const legacy = await ctx.imps.createImp({
    name: 'imp-build-old',
    image: 'base',
    kind: 'builder',
  });

  const helper = await ctx.imps.createImp({ name: 'helper', image: 'base' });
  const token = await ctx.writeBuilderClaim(helper.id, 'rights');

  const ask = { id: helper.id, by: 'impd' } as const;

  const shown = await ctx.impd.tableCore.imps.listImps('shown');
  const all = await ctx.impd.tableCore.imps.listImps('all');
  const publicImps = await ctx.client.imps.list();

  expect({
    shown: shown.map((imp) => imp.name),
    all: all.map((imp) => imp.name).toSorted(),
    publicImps: publicImps.map((imp) => imp.name),
  }).toStrictEqual({
    shown: [],
    all: [helper.name, legacy.name].toSorted(),
    publicImps: [],
  });

  await expect(ctx.client.imps.get({ name: helper.name })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  await expect(ctx.imps.openGuest(ask, { mode: 'now', countAs: null })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });

  await expect(ctx.imps.destroyImpId(helper.id)).resolves.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });

  const stale = buildClaimToken('images', 'earlier-helper');

  await expect(ctx.imps.destroyImpId(helper.id, stale)).resolves.toMatchObject({
    code: 'CLAIM_CHANGED',
  });

  const guest = await ctx.imps.openGuest(ask, { mode: 'now', countAs: null, token });

  guest.end();

  expect<string>(guest.imp.id).toBe(helper.id);

  await ctx.imps.destroyImpId(helper.id, token);

  const survivors = await listImps(ctx.db);

  expect(survivors.map((imp) => imp.id)).toStrictEqual([legacy.id]);
});
