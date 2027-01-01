import { expect, mock, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { buildClaimToken } from '../../core/claims/build-claim-token';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildTargetCaller } from '../../services/access/build-target-caller';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../test-utils/platform/create-imp';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { readImpById, readImpByName } from '../rows/list-imps';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {});

  return {
    db: harness.db,
    createTestImage: harness.createTestImage,
    restartImpd: harness.restartImpd,

    // a restart builds new ones
    get turns() {
      return harness.impd.imps;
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

  await expect(ctx.turns.withImp({ kind: 'name', name: 'dev' }, action)).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('#withImp names the imp in each log line of its action', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const lines = captureImpdLogs();

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await ctx.turns.withImp({ kind: 'name', name: 'dev' }, async () => {
    await Promise.resolve();

    getImpdLogger('memory').info('grew');
  });

  expect(lines).toStrictEqual(['INFO impd.memory imp=dev grew']);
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
  const refusal = ctx.turns.withImpId(imp.id, action);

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

  const seen = await ctx.turns.withImpId(
    imp.id,
    (locked) => Promise.resolve(locked?.claim?.refusal.code),
    {
      token: buildClaimToken('moves', 'leaving/seed'),
    },
  );

  expect(seen).toBe('MOVING');
});

test('#withImpId runs on an imp that is not moving', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const seen = await ctx.turns.withImpId(imp.id, (locked) => Promise.resolve(locked?.id));

  expect(seen).toBe(imp.id);
});

test('#tryWithImp refuses an imp whose move is in flight', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'receiving');

  const action = mock(() => Promise.resolve());

  const result = await ctx.turns.tryWithImp(imp.id, action);

  expect(result).toStrictEqual({ ran: false });
  expect(action).not.toHaveBeenCalled();
});

test('#tryWithImp runs on an imp that is not moving', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await ctx.turns.tryWithImp(imp.id, (locked) => Promise.resolve(locked?.id));

  expect(result).toStrictEqual({ ran: true, value: imp.id });
});

test('#withImp refuses a caller whose token was removed before its turn, and runs no action', async () => {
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

  const caller = buildTargetCaller(
    buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] }),
  );

  const refusal = ctx.turns.withImp({ kind: 'name', name: 'dev', caller }, action);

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

  const result = await ctx.turns.withImp({ kind: 'name', name: 'dev' }, action);

  expect(result).toBe('ran');
});

test("#withImp completes impd's repair of a sleeping imp whose memory is lost, then refuses a removed caller", async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpFact(ctx.db, imp.id, {
    kind: 'running',
    how: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'sleeping',
    vmID: 'v_first',
    detail: {},
    sleptAt: new Date(ctx.db.log.now()),
  });

  const caller = buildTargetCaller(
    buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] }),
  );

  const refusal = ctx.turns.withImp({ kind: 'name', name: 'dev', caller }, () => Promise.resolve());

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

  await seedImpFact(ctx.db, imp.id, {
    kind: 'running',
    how: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'sleeping',
    vmID: 'v_first',
    detail: {},
    sleptAt: new Date(ctx.db.log.now()),
  });

  const state = await ctx.turns.withImp({ kind: 'name', name: 'dev' }, (locked) =>
    Promise.resolve(locked.state),
  );

  expect(state).toBe('stopped');
});

test('#readParked answers PARKED with the operation that is parked on the imp', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const operationID = await seedOperation(ctx.db, {
    kind: 'sample.task',
    targetId: imp.id,
    state: 'queued',
    params: {},
    nowMs: Date.now(),
  });

  const before = ctx.turns.readParked(imp.id);

  await ctx.restartImpd();

  const after = ctx.turns.readParked(imp.id);

  expect(before).toBeNull();

  expect(after).toStrictEqual({
    kind: 'refused',
    code: 'PARKED',
    message: expect.toStartWith(`Operation ${operationID} is parked: `),
  });
});

test('#findParked names the operation that is parked on the imp', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const operationID = await seedOperation(ctx.db, {
    kind: 'sample.task',
    targetId: imp.id,
    state: 'queued',
    params: {},
    nowMs: Date.now(),
  });

  const before = ctx.turns.findParked(imp.id);

  await ctx.restartImpd();

  const after = ctx.turns.findParked(imp.id);

  expect(before).toBeNull();
  expect(after).toStrictEqual({ operationID, why: expect.toInclude('sample.task') });
});

test('#tryWhileRunning runs the action only on the VM that the caller names', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.turns.createImp({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  const action = mock(() => Promise.resolve());

  invariant(imp?.vmId !== undefined && imp.vmId !== null);

  const onOther = await ctx.turns.tryWhileRunning(imp.id, action, 'another-vm');

  const callsOnOther = action.mock.calls.length;

  const onSame = await ctx.turns.tryWhileRunning(imp.id, action, imp.vmId);

  expect({ onOther, callsOnOther, onSame, calls: action.mock.calls.length }).toStrictEqual({
    onOther: false,
    callsOnOther: 0,
    onSame: true,
    calls: 1,
  });
});

test('#tryWhileRunning runs nothing on a sleeping imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.turns.createImp({ name: 'dev' });

  await ctx.turns.sleepImp({ kind: 'name', name: 'dev' });

  const action = mock(() => Promise.resolve());

  const ran = await ctx.turns.tryWhileRunning(imp.id, action);

  expect({ ran, calls: action.mock.calls }).toStrictEqual({ ran: false, calls: [] });
});

test('#tryWithImp does not pass caller-supplied exceptions to the internal turn owner', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'receiving');

  const action = mock(() => Promise.resolve());

  const response: unknown = await Reflect.apply(ctx.turns.tryWithImp, undefined, [
    imp.id,
    action,
    { token: buildClaimToken('moves', 'arriving/seed') },
  ]);

  expect({ response, calls: action.mock.calls }).toStrictEqual({
    response: { ran: false },
    calls: [],
  });
});
