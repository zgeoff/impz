import { expect, onTestFinished, test } from 'bun:test';
import { truncateSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { Fit, FitInput } from '@impz/api';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv } from '@zgeoff/testing';
import fc from 'fast-check';
import invariant from 'tiny-invariant';
import { buildClaimToken } from '../core/claims/build-claim-token';
import { buildRefused, isRefused } from '../core/tables/refused';
import { seedAwakeUntil } from '../test-utils/platform/seed-awake-until';
import { seedServicePort } from '../test-utils/platform/seed-service-port';

// the governor counts each stub VM at 300 MiB
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  // an imp that the governor may not put to sleep
  const createHeldImp = async (name: string) => {
    const imp = await createReadyImp(harness.client, { name, image: 'base' });

    await seedAwakeUntil(harness.impd.tableCore, imp.id, Date.UTC(2026, 0, 2));

    // the wake reads the hold that the row now has
    await harness.client.imps.wake({ name: imp.id });
  };

  const hideImp = async (id: string) => {
    const core = harness.impd.tableCore;

    await harness.imps.withImpId(id, async (held) => {
      invariant(held);

      const result = await core.transact((trx) =>
        core.imps.claimImp(trx, held, 'impd', {
          token: buildClaimToken('images', id),
          ownerMay: 'run',
          isHidden: true,
          refusal: buildRefused('PRECONDITION_FAILED', 'This imp is hidden.'),
        }),
      );

      invariant(!isRefused(result));
    });
  };

  return { ...harness, createHeldImp, hideImp };
}

test('it gives every reason that a create would meet', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.createHeldImp('first');
  await ctx.createHeldImp('second');

  const fit = await ctx.client.system.fits({
    name: 'first',
    image: 'missing',
    cpuLimit: 64,
    networks: ['nowhere'],
  });

  expect(fit).toStrictEqual({
    fits: false,
    reasons: [
      {
        code: 'NOT_FOUND',
        message: 'image missing not found',
        data: { kind: 'image', name: 'missing' },
      },
      {
        code: 'NOT_FOUND',
        message: 'network nowhere not found',
        data: { kind: 'network', name: 'nowhere' },
      },
      { code: 'BAD_REQUEST', message: "a CPU limit is from 0.1 to the host's 8 cores" },
      {
        code: 'CONFLICT',
        message: 'imp first already exists',
        data: { kind: 'imp', name: 'first' },
      },
      {
        code: 'RAM_BUDGET_EXCEEDED',
        message: expect.any(String),
        data: expect.objectContaining({ budgetMib: 800, usedMib: 600, requestedMib: 256 }),
      },
    ],
    sleepsOthers: false,
    freeMemoryMib: 200,
    freeDiskBytes: expect.any(Number),
  });
});

test('it gives FILES_MISSING as the one reason for an image whose files are gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await rm(`${ctx.dataDir}/images/base/rootfs.ext4`);

  const fit = await ctx.client.system.fits({ name: 'next', image: 'base' });

  expect(fit.reasons).toStrictEqual([
    {
      code: 'FILES_MISSING',
      message:
        'the files of image base are missing from this host; make the image again under this name',
    },
  ]);
});

test('it gives the reason that a create is then refused for first', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '2048');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'taken' });

  truncateSync(`${ctx.dataDir}/images/base/rootfs.ext4`, 2 * 1024 ** 3);

  const openBytes = ctx.diskUsage.availableBytes;

  // each key but the name is a fault, and so is the name of an imp that exists
  const inputArb = fc.record(
    {
      name: fc.constantFrom('next', 'taken'),
      image: fc.constant('missing'),
      networks: fc.tuple(fc.constant('nowhere')),
      diskMib: fc.constant(1024),
      cpuLimit: fc.constant(64),
      memoryMib: fc.constant(4096),
    },
    { requiredKeys: ['name'] },
  );

  const caseArb = fc
    .record({ input: inputArb, isDiskFull: fc.boolean() })
    .filter(
      (drawn) =>
        drawn.isDiskFull || drawn.input.name === 'taken' || Object.keys(drawn.input).length > 1,
    );

  const orderProperty = fc.asyncProperty(caseArb, async (drawn) => {
    ctx.diskUsage.availableBytes = drawn.isDiskFull ? 0 : openBytes;

    const fit = await ctx.client.system.fits(drawn.input);

    await expect(createReadyImp(ctx.client, drawn.input)).rejects.toMatchObject({
      code: fit.reasons[0]?.code,
      message: fit.reasons[0]?.message,
    });
  });

  await fc.assert(orderProperty, { numRuns: 60 });
});

test.each<{ readonly reason: string; readonly input: FitInput }>([
  { reason: 'a missing image', input: { name: 'next', image: 'missing' } },
  { reason: 'a taken name', input: { name: 'taken' } },
  { reason: 'a taken host label', input: { name: 'web--shop' } },
  { reason: 'more CPU than the host has', input: { name: 'next', cpuLimit: 64 } },
  { reason: 'a missing network', input: { name: 'next', networks: ['nowhere'] } },
  { reason: 'a disk smaller than the image', input: { name: 'next', diskMib: 1024 } },
  { reason: 'more memory than the budget', input: { name: 'next', memoryMib: 4096 } },
])('it answers $reason with the code that a create then gives', async (row) => {
  updateEnv('IMP_RAM_BUDGET_MIB', '2048');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'taken' });
  await createReadyImp(ctx.client, { name: 'web', project: 'shop' });

  truncateSync(`${ctx.dataDir}/images/base/rootfs.ext4`, 2 * 1024 ** 3);

  const fit = await ctx.client.system.fits(row.input);

  expect(fit.reasons).toHaveLength(1);

  await expect(createReadyImp(ctx.client, row.input)).rejects.toMatchObject({
    code: fit.reasons[0]?.code,
  });
});

test("it fills a create's defaults", async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1024');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '2048');
  updateEnv('IMP_DEFAULT_IMAGE', 'house');

  const ctx = await setupTest();
  const fit = await ctx.client.system.fits({});

  await expect(createReadyImp(ctx.client, {})).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'image', name: 'house' },
  });

  await ctx.createTestImage('house');

  await expect(createReadyImp(ctx.client, {})).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message: fit.reasons[1]?.message,
  });

  expect(fit.reasons).toStrictEqual([
    {
      code: 'NOT_FOUND',
      message: 'image house not found',
      data: { kind: 'image', name: 'house' },
    },
    {
      code: 'RAM_BUDGET_EXCEEDED',
      message: expect.any(String),
      data: expect.objectContaining({ requestedMib: 2048 }),
    },
  ]);
});

test('it says that idle imps would sleep, and puts none to sleep', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'idle' });
  await createReadyImp(ctx.client, { name: 'other' });

  ctx.advance(1000);

  const before = await ctx.client.imps.list();
  const fit = await ctx.client.system.fits({ name: 'next' });
  const after = await ctx.client.imps.list();

  expect(after).toStrictEqual(before);
  expect(fit).toMatchObject({ fits: true, reasons: [], sleepsOthers: true });
});

test('it answers that an imp does not fit when only the sleep of an image builder would make room', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.createHeldImp('held');

  const builder = await createReadyImp(ctx.client, { name: 'imp-build-x' });

  await ctx.hideImp(builder.id);

  ctx.advance(1000);

  const fit = await ctx.client.system.fits({ name: 'next' });

  expect(fit).toStrictEqual({
    fits: false,
    reasons: [
      {
        code: 'RAM_BUDGET_EXCEEDED',
        message: expect.any(String),
        data: {
          budgetMib: 800,
          usedMib: 600,
          requestedMib: 256,
          neededMib: 56,
          protected: [{ name: 'held', ramMib: 300, leased: true, busy: false }],
          protectedHidden: 0,
        },
      },
    ],
    sleepsOthers: false,
    freeMemoryMib: 200,
    freeDiskBytes: expect.any(Number),
  });
});

test('it puts no imp to sleep for a create that an image builder leaves no room for', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const idle = await createReadyImp(ctx.client, { name: 'idle', memoryMib: 256 });
  const builder = await createReadyImp(ctx.client, { name: 'imp-build-x', memoryMib: 256 });

  await ctx.hideImp(builder.id);

  ctx.advance(1000);

  await expect(createReadyImp(ctx.client, { name: 'next', memoryMib: 640 })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  const after = await ctx.client.imps.get({ name: idle.id });

  expect(after.state).toBe('running');
});

test('it answers a full disk with the code that a create then gives', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.diskUsage.availableBytes = 0;

  const fit = await ctx.client.system.fits({ name: 'next' });

  expect(fit).toMatchObject({ fits: false, freeDiskBytes: 0 });
  expect(fit.reasons).toHaveLength(1);

  await expect(createReadyImp(ctx.client, { name: 'next' })).rejects.toMatchObject({
    code: fit.reasons[0]?.code,
  });
});

test('it gives a caller who may not make the imp that reason alone, whether or not its name is free', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const limited = ctx.buildClient(made.secret);

  const free = await limited.system.fits({ name: 'secret' });

  await createReadyImp(ctx.client, { name: 'secret' });

  const taken = await limited.system.fits({ name: 'secret' });

  expect(free.reasons).toStrictEqual([
    expect.objectContaining({ code: 'FORBIDDEN', message: expect.any(String) }),
  ]);

  expect(taken.reasons).toStrictEqual(free.reasons);
});

test('it counts the imps that keep the host full without naming those that the caller may not see', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.createHeldImp('dev-old');
  await ctx.createHeldImp('secret');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });
  const fit = await ctx.buildClient(made.secret).system.fits({ name: 'dev-new' });

  expect(fit.reasons).toStrictEqual([
    {
      code: 'RAM_BUDGET_EXCEEDED',
      message: expect.stringMatching(/^(?!.*secret)/u),
      data: expect.objectContaining({
        protected: [expect.objectContaining({ name: 'dev-old' })],
        protectedHidden: 1,
      }),
    },
  ]);
});

test.each<{
  readonly reason: string;
  readonly input: FitInput;
  readonly refusal: Fit['reasons'][number];
}>([
  {
    reason: 'an address that another imp has',
    input: { name: 'pr-142--shop' },
    refusal: {
      code: 'CONFLICT',
      message:
        'imp pr-142--shop would share its host label with another imp; choose another name or project',
      data: { kind: 'imp', name: 'pr-142--shop' },
    },
  },
  {
    reason: 'an address that a service of another imp has',
    input: { name: 'web--vault' },
    refusal: {
      code: 'CONFLICT',
      message:
        'imp web--vault would share the address web--vault with another imp; choose another imp name',
      data: { kind: 'imp', name: 'web--vault' },
    },
  },
  {
    reason: 'a template made from another imp',
    input: { name: 'pr-1', image: 'tpl' },
    refusal: {
      code: 'FORBIDDEN',
      message: 'token dev may not use template tpl: that needs manage on the imp it was made from',
      data: { reason: 'imp_out_of_scope', closest: null },
    },
  },
])(
  'it refuses $reason without naming the imp to a caller who may not see it, as a create does',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

    const vault = await createReadyImp(ctx.client, { name: 'vault' });

    await seedServicePort(ctx.db, vault.id, { service: 'web', port: 3000 });

    await ctx.client.templates.create({ imp: 'vault', name: 'tpl' });

    const made = await ctx.client.tokens.create({
      name: 'dev',
      scope: 'manage',
      imps: ['pr-*', 'web--*'],
    });

    const limited = ctx.buildClient(made.secret);

    const fit = await limited.system.fits(row.input);

    expect(fit.reasons).toStrictEqual([row.refusal]);

    await expect(createReadyImp(limited, row.input)).rejects.toMatchObject(row.refusal);
  },
);

test('it names the imp that has the address to a caller who may see it, as a create does', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const fit = await ctx.client.system.fits({ name: 'pr-142--shop' });

  const refusal = {
    code: 'CONFLICT',
    message: 'imp pr-142--shop would share its host label with imp shop/pr-142',
    data: { kind: 'imp', name: 'pr-142--shop' },
  };

  expect(fit.reasons).toStrictEqual([refusal]);

  await expect(createReadyImp(ctx.client, { name: 'pr-142--shop' })).rejects.toMatchObject(refusal);
});

test('it names the source of a template to a caller who may only read it, by its project and name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'widget', project: 'shop' });

  await ctx.client.templates.create({ imp: 'shop/widget', name: 'tpl' });

  const made = await ctx.client.tokens.create({
    name: 'dev',
    grants: [
      { scope: 'manage', on: { names: ['pr-*'] } },
      { scope: 'read', on: { projects: ['shop'] } },
    ],
  });

  const limited = ctx.buildClient(made.secret);

  const fit = await limited.system.fits({ name: 'pr-1', image: 'tpl' });

  const refusal = {
    code: 'FORBIDDEN',
    message:
      'token dev may not use template tpl: that needs manage on imp shop/widget it was made from',
    data: {
      reason: 'imp_out_of_scope',
      closest: { scope: 'read', on: { projects: ['shop'] } },
    },
  };

  expect(fit.reasons).toStrictEqual([refusal]);

  await expect(createReadyImp(limited, { name: 'pr-1', image: 'tpl' })).rejects.toMatchObject(
    refusal,
  );
});

test.each<{
  readonly reason: string;
  readonly input: FitInput;
  readonly refusal: { readonly code: string; readonly message: string; readonly data: object };
}>([
  {
    reason: 'its address',
    input: { name: 'widget--shop' },
    refusal: {
      code: 'CONFLICT',
      message:
        'imp widget--shop would share its host label with another imp; choose another name or project',
      data: { kind: 'imp', name: 'widget--shop' },
    },
  },
  {
    reason: 'a template made from it',
    input: { name: 'widget--next', image: 'tpl' },
    refusal: {
      code: 'FORBIDDEN',
      message: 'token dev may not use template tpl: that needs manage on the imp it was made from',
      data: { reason: null, closest: null },
    },
  },
])('it refuses $reason without naming a hidden imp to a caller who may read it', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const hidden = await createReadyImp(ctx.client, { name: 'widget', project: 'shop' });

  await ctx.client.templates.create({ imp: 'shop/widget', name: 'tpl' });
  await ctx.hideImp(hidden.id);

  const made = await ctx.client.tokens.create({
    name: 'dev',
    grants: [
      { scope: 'manage', on: { names: ['widget--*'] } },
      { scope: 'read', on: { projects: ['shop'] } },
    ],
  });

  const limited = ctx.buildClient(made.secret);

  const fit = await limited.system.fits(row.input);

  expect(fit.reasons).toStrictEqual([row.refusal]);

  await expect(createReadyImp(limited, row.input)).rejects.toMatchObject(row.refusal);
});

test('it does not say what a start would do to other imps when the caller may not make the imp', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'idle' });
  await createReadyImp(ctx.client, { name: 'other' });

  ctx.advance(1000);

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });
  const fit = await ctx.buildClient(made.secret).system.fits({ name: 'next' });

  expect(fit).toMatchObject({
    fits: false,
    reasons: [{ code: 'FORBIDDEN' }],
    sleepsOthers: false,
  });
});

test('it gives an imp with no name the priority that its generated name has', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1024');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_PRIORITY_RAM_MIB', '512');
  updateEnv('IMP_PRIORITY_IMPS', 'imp-*');

  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.createHeldImp('first');

  const named = await ctx.client.system.fits({ name: 'next' });
  const unnamed = await ctx.client.system.fits({});

  expect([named, unnamed]).toMatchObject([
    { fits: false, reasons: [{ code: 'RAM_BUDGET_EXCEEDED' }] },
    { fits: true, reasons: [] },
  ]);

  await expect(createReadyImp(ctx.client, {})).resolves.toMatchObject({
    name: expect.stringMatching(/^imp-/u),
  });
});

test('it refuses a token with read scope', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'watcher', scope: 'read' });

  await expect(ctx.buildClient(made.secret).system.fits({ name: 'next' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});
