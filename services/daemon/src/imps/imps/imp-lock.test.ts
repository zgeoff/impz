import { expect, mock, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImp, readImpById, updateImpMove } from '../../platform/db/list-imps';
import { removeTokenRecord, writeTokenRecord } from '../../platform/db/list-token-records';
import { updateImpState } from '../../platform/db/update-imp-state';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import { createTestVmRuntime } from '../../test-utils/vm/create-test-vm-runtime';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { createImpContext } from './imp-context';
import { createImpLock } from './imp-lock';
import { NO_KERNEL_OOPS } from './kernel-oops-watch';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {});

  const cgroups = createCpuCgroups({ root: '/nonexistent' });

  const runtime = createTestVmRuntime({
    runner: harness.fake.startGeneration(),
    config: harness.config,
    cgroups,
    findPaths: harness.storage.resolveImpPaths,
  });

  // every VM the lock probes answers as healthy, after the test's hook for that probe has run
  const probes = { alive: true, count: 0, hooks: new Map<number, () => Promise<unknown>>() };

  const context = createImpContext({
    operations: harness.impd.governed.operations,
    clock: harness.clock,
    config: harness.config,
    db: harness.db,
    taps: {
      setupTap: () => Promise.resolve(),
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
    admission: {
      admit: () => Promise.resolve(),
      release: () => {},
      holdPool: () => false,
      commitPool: () => Promise.resolve(),
      settlePool: () => Promise.resolve(),
    },
    vms: {
      ...runtime,
      probeVm: async () => {
        probes.count += 1;

        await probes.hooks.get(probes.count)?.();

        return probes.alive;
      },
    },
    storage: harness.storage,
    artifacts: harness.artifacts,
    identity: harness.readIdentity(),
    storageGate: harness.storageGate,
    cgroups,
    host: buildStubHostResources(),
    probeUffdDevice: () => false,
    probeTransparentHugePages: () => true,
    growFilesystem: () => Promise.resolve(false),
    sleep: () => Promise.resolve(),
    sleepTiming: { now: () => 0, sleep: () => Promise.resolve() },
    kernelOops: NO_KERNEL_OOPS,
    readNetBytes: () => null,
    runCommand: () => Promise.resolve({ exitCode: 127, stdout: '', stderr: 'no command here' }),
  });

  return {
    db: harness.db,
    createTestImage: harness.createTestImage,
    lock: createImpLock(context),
    probes,
    onProbe: (nth: number, hook: () => Promise<unknown>) => {
      probes.hooks.set(nth, hook);
    },
  };
}

test('#withImp refuses an imp whose move is in flight', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  const action = mock(() => Promise.resolve());

  await expect(ctx.lock.withImp({ kind: 'name', name: 'dev' }, action)).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('#withImpId refuses an imp whose move is in flight', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  const action = mock(() => Promise.resolve());
  const refusal = ctx.lock.withImpId(imp.id, action);

  await expect(refusal).rejects.toMatchObject({ code: 'MOVING' });

  expect(action).not.toHaveBeenCalled();
});

test("#withImpId runs the move's own call on a moving imp", async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  const seen = await ctx.lock.withImpId(imp.id, (locked) => Promise.resolve(locked?.moveState), {
    isMove: true,
  });

  expect(seen).toBe('sending');
});

test('#withImpId runs on an imp that is not moving', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const seen = await ctx.lock.withImpId(imp.id, (locked) => Promise.resolve(locked?.id));

  expect(seen).toBe(imp.id);
});

test('#tryWithImpId refuses an imp whose move is in flight', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'receiving');

  const action = mock(() => Promise.resolve());

  const result = await ctx.lock.tryWithImpId(imp.id, action);

  expect(result).toStrictEqual({ ran: false });
  expect(action).not.toHaveBeenCalled();
});

test("#tryWithImpId runs the move's own call on a moving imp", async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'receiving');

  const result = await ctx.lock.tryWithImpId(
    imp.id,
    (locked) => Promise.resolve(locked?.moveState),
    { isMove: true },
  );

  expect(result).toStrictEqual({ ran: true, value: 'receiving' });
});

test('#tryWithImpId runs on an imp that is not moving', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await ctx.lock.tryWithImpId(imp.id, (locked) => Promise.resolve(locked?.id));

  expect(result).toStrictEqual({ ran: true, value: imp.id });
});

test('#withImp refuses a caller whose token was removed before it held the lock, and runs no action', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const action = mock(() => Promise.resolve());

  const caller = buildMockPrincipal({
    credentialId: 'gone',
    revokedBy: ['gone'],
  });

  const refusal = ctx.lock.withImp({ kind: 'name', name: 'dev', caller }, action);

  await expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(action).not.toHaveBeenCalled();
});

test('#withImp runs a call from impd itself, which names no caller', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const action = mock(() => Promise.resolve('ran'));

  const result = await ctx.lock.withImp({ kind: 'name', name: 'dev' }, action);

  expect(result).toBe('ran');
});

test('#withImp refuses a caller whose token goes while the locked probe finds the VM healthy, and runs no action', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running', vmId: 'vm-dev' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });

  // the first probe is the read before the lock, the second the read under it
  ctx.onProbe(2, () => removeTokenRecord(ctx.db, token.id));

  const before = await readImpById(ctx.db, imp.id);

  const action = mock(() => Promise.resolve());
  const refusal = ctx.lock.withImp({ kind: 'name', name: 'dev', caller }, action);

  await expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const after = await readImpById(ctx.db, imp.id);

  expect([action.mock.calls, after]).toStrictEqual([[], before]);
});

test("#withImp completes impd's repair of a sleeping imp whose memory is lost, then refuses a removed caller", async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running' });
  await updateImpState(ctx.db, imp.id, { reason: 'slept', state: 'sleeping' });

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });
  const refusal = ctx.lock.withImp({ kind: 'name', name: 'dev', caller }, () => Promise.resolve());

  await expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.state).toBe('stopped');
});

test('#withImp repairs a sleeping imp whose memory is lost for a call from impd itself', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running' });
  await updateImpState(ctx.db, imp.id, { reason: 'slept', state: 'sleeping' });

  const state = await ctx.lock.withImp({ kind: 'name', name: 'dev' }, (locked) =>
    Promise.resolve(locked.state),
  );

  expect(state).toBe('stopped');
});

test('#withNewImp holds the ID through insertion and creation, then admits the next caller after a cancellation', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const id = Bun.randomUUIDv7();

  const record = buildMockNewImp({
    id,
    name: 'birch',
    imageName: image.name,
    imageArtifactId: image.id,
  });

  const inserted = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];

  onTestFinished(() => {
    release.resolve();
  });

  const creating = ctx.lock.withNewImp(
    id,
    async () => {
      const tried = await ctx.lock.tryWithImpId(id, () => Promise.resolve());
      const imp = await createImp(ctx.db, record);

      inserted.resolve(tried.ran);

      return imp;
    },
    async () => {
      await release.promise;

      events.push('created');
    },
  );

  const ranBeforeInsert = await inserted.promise;

  const controller = new AbortController();

  const cancelled = ctx.lock.withImpId(id, () => Promise.resolve(events.push('cancelled')), {
    signal: controller.signal,
  });

  const waiting = ctx.lock.withImpId(id, (held) =>
    Promise.resolve(events.push(held?.name ?? 'missing')),
  );

  controller.abort(new Error('disconnected'));

  await expect(cancelled).rejects.toThrow('disconnected');

  const queued = ctx.lock.countQueued(id);

  release.resolve();

  await Promise.all([creating, waiting]);

  expect({ ranBeforeInsert, queued, events }).toStrictEqual({
    ranBeforeInsert: false,
    queued: 2,
    events: ['created', 'birch'],
  });
});

test('#observeTurn invalidates a running read repaired without a turn', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'chalk', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running', vmId: 'vm-chalk' });

  const read = ctx.lock.observeTurn(imp.id);

  ctx.probes.alive = false;

  const repaired = await ctx.lock.findImp({ kind: 'resolved', imp });

  const fresh = ctx.lock.observeTurn(imp.id);

  expect(repaired.state).toBe('stopped');
  expect(read.isFree()).toBeFalse();
  expect(fresh.isFree()).toBeTrue();

  read.end();
  fresh.end();
});
