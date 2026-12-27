import { expect, expectTypeOf, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { createImp, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { updateImpState } from '../../platform/db/update-imp-state';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import { createTestVmRuntime } from '../../test-utils/vm/create-test-vm-runtime';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { createImpContext } from './imp-context';
import { createImpLock } from './imp-lock';
import type { LockedImp } from './imp-lock';
import { NO_KERNEL_OOPS } from './kernel-oops-watch';
import { updateLockedImpState } from './update-locked-imp-state';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {});

  const cgroups = createCpuCgroups({ root: '/nonexistent' });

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
    vms: createTestVmRuntime({
      runner: harness.fake.startGeneration(),
      config: harness.config,
      cgroups,
      findPaths: harness.storage.resolveImpPaths,
    }),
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
  };
}

test('it moves a creating imp to stopped', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const stopped = await ctx.lock.withImpId(imp.id, (locked) => {
    invariant(locked);

    return updateLockedImpState(ctx.db, locked, { reason: 'stopped', state: 'stopped' });
  });

  expect(stopped.state).toBe('stopped');
});

test('it refuses a move the lifecycle table does not list', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'stopped', state: 'stopped' });

  const refusal = ctx.lock.withImpId(imp.id, (locked) => {
    invariant(locked);

    return updateLockedImpState(ctx.db, locked, { reason: 'slept', state: 'sleeping' });
  });

  await expect(refusal).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'stopped', allowed: ['running'] },
  });
});

test('it refuses a record kept past the callback that held its lock', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const kept = await ctx.lock.withImpId(imp.id, (locked) => Promise.resolve(locked));

  invariant(kept);

  const refusal = updateLockedImpState(ctx.db, kept, { reason: 'stopped', state: 'stopped' });

  await expect(refusal).rejects.toThrow(/a state write needs the imp's lock/u);
});

test('it refuses a plain imp record that carries no lock, and leaves the database as it was', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const plain = await readImpById(ctx.db, imp.id);

  invariant(plain);

  // Reflect.apply takes untyped arguments, the way a caller that lost the lock's type would call
  const called: unknown = Reflect.apply(updateLockedImpState, undefined, [
    ctx.db,
    plain,
    { reason: 'stopped', state: 'stopped' },
  ]);

  const refusal = Promise.resolve(called);

  await Promise.allSettled([refusal]);

  const after = await readImpById(ctx.db, imp.id);

  await expect(refusal).rejects.toThrow(/a state write needs the imp's lock/u);

  expect(after).toStrictEqual(plain);
});

test('it takes only an imp record that carries the lock, as its type says', () => {
  expectTypeOf<ImpRecord>().not.toExtend<LockedImp>();
  expectTypeOf<Parameters<typeof updateLockedImpState>[1]>().toEqualTypeOf<LockedImp>();
});
