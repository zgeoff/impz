import { expect, mock, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImp, readImpById, updateImpMove } from '../../platform/db/list-imps';
import { removeTokenRecord, writeTokenRecord } from '../../platform/db/list-token-records';
import { updateImpState } from '../../platform/db/update-imp-state';
import type { Principal } from '../../platform/principal/types';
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

  const context = createImpContext({
    config: harness.config,
    db: harness.db,
    taps: {
      setupTap: () => Promise.resolve(),
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
    admission: { admit: () => Promise.resolve(), release: () => {} },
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

test('#withImp refuses an imp whose move is in flight', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  const action = mock(() => Promise.resolve());

  expect(ctx.lock.withImp({ kind: 'name', name: 'dev' }, action)).rejects.toMatchObject({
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

  expect(refusal).rejects.toMatchObject({ code: 'MOVING' });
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

  expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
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

test('#withNewImp refuses a caller whose token was removed, and inserts no imp', async () => {
  const ctx = await setupTest();

  const insert = mock(() => Promise.reject(new Error('the imp was inserted')));

  const caller = buildMockPrincipal({
    credentialId: 'gone',
    revokedBy: ['gone'],
  });

  const refusal = ctx.lock.withNewImp('imp-1', insert, () => Promise.resolve(), caller);

  expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(insert).not.toHaveBeenCalled();
});

test('#withImp refuses a removed caller before the locked read repairs a sleeping imp whose memory is lost', async () => {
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

  expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([refusal]);

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.state).toBe('sleeping');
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

test('#withImp refuses a caller whose token went before the repair of a sleeping imp, and repairs nothing', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running' });
  await updateImpState(ctx.db, imp.id, { reason: 'slept', state: 'sleeping' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const base = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const reads = { count: 0 };

  // the first check, before the lock's read of the imp, passes; the token goes before the second,
  // which the repair of the lost memory makes
  const caller: Principal = {
    ...base,
    get revokedBy() {
      reads.count += 1;

      if (reads.count === 2) {
        void removeTokenRecord(ctx.db, token.id);
      }

      return base.revokedBy;
    },
  };

  const refusal = ctx.lock.withImp({ kind: 'name', name: 'dev', caller }, () => Promise.resolve());

  expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([refusal]);

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.state).toBe('sleeping');
});
