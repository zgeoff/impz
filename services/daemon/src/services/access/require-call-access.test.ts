import { expect, test } from 'bun:test';
import { callerContract, collectProcedureAccess } from '@impz/api';
import { buildRamBudgetError } from '../../core/host-memory/ram-budget-error';
import { buildMockImpAttributes } from '../../test-utils/identity/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { buildCallerAccess } from './build-caller-access';
import { requireCallAccess } from './require-call-access';
import { toCallerError } from './to-caller-error';
import type { CheckedImp } from './types';

function setupTest(imps: readonly CheckedImp[] = []) {
  const reads: string[] = [];
  const procedures = collectProcedureAccess(callerContract);

  const run = (
    procedure: string,
    caller: ReturnType<typeof buildMockPrincipal>,
    input: unknown,
  ) => {
    const access = procedures.find((entry) => entry.path === procedure)?.access;

    return requireCallAccess(
      {
        procedure,
        access: access?.on === 'none' ? null : (access ?? null),
        principal: caller,
        input,
        onClaimedImp: 'refused',
      },
      {
        readImp: (ref) => {
          const text = ref.kind === 'id' ? ref.id : `${ref.project ?? ''}/${ref.name}`;

          reads.push(text);

          const found = imps.find((imp) =>
            ref.kind === 'id'
              ? imp.id === ref.id
              : imp.name === ref.name && imp.project === ref.project,
          );

          return Promise.resolve(found ?? null);
        },
        readSecretGeneration: () => Promise.resolve(null),
        readImage: () => Promise.resolve(undefined),
        now: () => 0,
      },
    );
  };

  return { run, reads };
}

test('it refuses a manage call on an imp the caller reads, with the read grant as the closest', async () => {
  const ctx = setupTest([buildMockCoreImp({ project: null, name: 'dev-a' })]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  await expect(ctx.run('imps.remove', caller, { name: 'dev-a' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'scope', closest: { scope: 'read', on: { names: ['dev-*'] } } },
  });
});

test.each([['imps.get'], ['imps.remove']])(
  'it fails %s on an imp no grant reaches with the error of a name that does not exist',
  async (procedure) => {
    const hidden = setupTest([buildMockCoreImp({ project: null, name: 'prod-a' })]);
    const absent = setupTest();
    const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

    const expected = {
      code: 'NOT_FOUND',
      message: 'imp prod-a not found',
      data: { kind: 'imp', name: 'prod-a' },
    };

    await expect(hidden.run(procedure, caller, { name: 'prod-a' })).rejects.toMatchObject(expected);
    await expect(absent.run(procedure, caller, { name: 'prod-a' })).rejects.toMatchObject(expected);
  },
);

test('it lets a manage caller with patterns expose an imp inside them', async () => {
  const ctx = setupTest([buildMockCoreImp({ project: null, name: 'dev-a' })]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });
  const outcome = ctx.run('imps.expose', caller, { name: 'dev-a' });

  await expect(outcome).toResolve();
});

test('it refuses an exec caller an expose of an imp it sees', async () => {
  const ctx = setupTest([buildMockCoreImp({ project: null, name: 'dev-a' })]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'exec', on: { names: ['dev-*'] } }] });

  await expect(ctx.run('imps.expose', caller, { name: 'dev-a' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'scope' },
  });
});

test.each([['networks.join'], ['networks.leave']])(
  'it lets a manage caller with patterns change the network of an imp inside them with %s',
  async (procedure) => {
    const ctx = setupTest([buildMockCoreImp({ project: null, name: 'dev-a' })]);
    const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });
    const outcome = ctx.run(procedure, caller, { network: 'lab', name: 'dev-a' });

    await expect(outcome).toResolve();
  },
);

test('it refuses a call with no access rule to every caller', async () => {
  const ctx = setupTest();

  await expect(ctx.run('imps.someday', buildMockPrincipal(), {})).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'this call has no access rule',
  });
});

test('it refuses a host-wide call to a caller with patterns, with no closest grant', async () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

  await expect(ctx.run('secrets.add', caller, {})).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: `token ${caller.display} is limited to some imps; this call is host-wide`,
    data: { reason: null, closest: null },
  });
});

test('it reads the imp a call names once', async () => {
  const ctx = setupTest([buildMockCoreImp({ project: null, name: 'dev-a' })]);

  await ctx.run('imps.sleep', buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] }), {
    name: 'dev-a',
  });

  expect(ctx.reads).toStrictEqual(['/dev-a']);
});

test('it fails a read caller destroying a missing name inside its patterns as not found', async () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  await expect(ctx.run('imps.remove', caller, { name: 'dev-gone' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'dev-gone' },
  });
});

test.each([
  ['imps.create', {}],
  ['imps.sleep', {}],
  ['images.add', { ref: `registry.test/team/app@sha256:${'a'.repeat(64)}` }],
])('it refuses %s with no name to a caller whose pattern is *', async (procedure, input) => {
  const ctx = setupTest();

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { names: ['*'] } }],
    imageRefPrefix: 'registry.test/team/',
  });

  await expect(ctx.run(procedure, caller, input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'imp_out_of_scope' },
  });
});

test('it lets a caller with no imp limit create an imp with no name', async () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });
  const outcome = ctx.run('imps.create', caller, {});

  await expect(outcome).toResolve();
});

test('it returns the imp a project reference names, by the field that holds it', async () => {
  const imp = buildMockCoreImp({ name: 'pr-142', project: 'shop' });
  const ctx = setupTest([imp]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { projects: ['shop'] } }] });

  const resolved = await ctx.run('imps.sleep', caller, { name: 'shop/pr-142' });

  expect(resolved).toStrictEqual({ name: imp });
});

test('it returns the imp an ID names', async () => {
  const imp = buildMockCoreImp({
    id: '01980000-0000-7000-8000-000000000142',
    name: 'pr-142',
    project: 'shop',
  });

  const ctx = setupTest([imp]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { projects: ['shop'] } }] });

  const resolved = await ctx.run('imps.sleep', caller, { name: imp.id });

  expect(resolved).toStrictEqual({ name: imp });
});

test('it reads a plain name as the imp with no project', async () => {
  const ctx = setupTest([buildMockCoreImp({ name: 'pr-142', project: 'shop' })]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });

  await expect(ctx.run('imps.sleep', caller, { name: 'pr-142' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test.each([['shop/pr-142'], ['shop/missing']])(
  'it fails %s with the not found of a caller whose grant names another project',
  async (name) => {
    const ctx = setupTest([buildMockCoreImp({ name: 'pr-142', project: 'shop' })]);

    const caller = buildMockPrincipal({
      grants: [{ scope: 'manage', on: { projects: ['blog'] } }],
    });

    await expect(ctx.run('imps.get', caller, { name })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: `imp ${name} not found`,
      data: { kind: 'imp', name },
    });
  },
);

test('it refuses a caller with a name grant and no projects a create into a project', async () => {
  const ctx = setupTest();
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['pr-*'] } }] });

  await expect(
    ctx.run('imps.create', caller, { name: 'pr-142', project: 'shop' }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'imp_out_of_scope' } });
});

test('it lets a caller with a grant on a project create an imp in it', async () => {
  const ctx = setupTest();

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await expect(ctx.run('imps.create', caller, { name: 'pr-142', project: 'shop' })).toResolve();
});

test('it refuses a caller with a grant on a label a create with other labels', async () => {
  const ctx = setupTest();

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { labels: { tier: 'web' } } }],
  });

  await expect(
    ctx.run('imps.create', caller, { name: 'pr-142', labels: { tier: 'db' } }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'imp_out_of_scope' } });
});

test('it refuses a caller with a name grant and no projects a fork into a project', async () => {
  const source = buildMockCoreImp({ project: null, name: 'dev-a' });
  const ctx = setupTest([source]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

  await expect(
    ctx.run('imps.fork', caller, { source: 'dev-a', name: 'dev-b', project: 'shop' }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'imp_out_of_scope' } });
});

test('it checks a fork that names no project in its source’s project', async () => {
  const source = buildMockCoreImp({ name: 'pr-142', project: 'shop' });
  const ctx = setupTest([source]);

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await expect(ctx.run('imps.fork', caller, { source: 'shop/pr-142', name: 'pr-143' })).toResolve();
});

test('it checks a fork that names a null project as one in no project, not in its source’s project', async () => {
  const source = buildMockCoreImp({ name: 'pr-142', project: 'shop' });
  const ctx = setupTest([source]);

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await expect(
    ctx.run('imps.fork', caller, { source: 'shop/pr-142', name: 'pr-143', project: null }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'imp_out_of_scope' } });
});

test('it refuses a caller with a name grant and no projects an update that moves an imp into a project', async () => {
  const ctx = setupTest([buildMockCoreImp({ project: null, name: 'dev-a' })]);
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

  await expect(
    ctx.run('imps.update', caller, { name: 'dev-a', project: 'shop' }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'imp_out_of_scope' },
  });
});

test('it refuses a caller with a grant on a project an update that moves an imp out of it', async () => {
  const ctx = setupTest([buildMockCoreImp({ name: 'pr-142', project: 'shop' })]);

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await expect(
    ctx.run('imps.update', caller, { name: 'shop/pr-142', project: null }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'imp_out_of_scope' } });
});

test('it refuses a caller with a grant on a label an update that relabels the imp out of it', async () => {
  const ctx = setupTest([
    buildMockCoreImp({ project: null, name: 'dev-a', labels: { tier: 'web' } }),
  ]);

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { labels: { tier: 'web' } } }],
  });

  await expect(
    ctx.run('imps.update', caller, { name: 'dev-a', labels: { tier: 'db' } }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'imp_out_of_scope' } });
});

test('it lets a caller with a grant on a project update an imp in it without moving it', async () => {
  const ctx = setupTest([buildMockCoreImp({ name: 'pr-142', project: 'shop' })]);

  const caller = buildMockPrincipal({
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await expect(
    ctx.run('imps.update', caller, { name: 'shop/pr-142', labels: { tier: 'web' } }),
  ).toResolve();
});

test('#toCallerError shows a caller the protected imps it may manage, and counts the rest', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
      {
        name: 'prod',
        ramMib: 2048,
        leased: false,
        busy: true,
        attributes: buildMockImpAttributes({ name: 'prod' }),
      },
    ],
  });

  expect(toCallerError(error, { principal: caller, nowMs: 1_000_000 })).toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      neededMib: 416,
      protected: [{ name: 'dev-a', ramMib: 1024, leased: true, busy: false }],
      protectedHidden: 1,
    },
  });
});

test('#toCallerError hides every protected imp from a caller that may only read them', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
    ],
  });

  expect(toCallerError(error, { principal: caller, nowMs: 1_000_000 })).toMatchObject({
    data: { protected: [], protectedHidden: 1 },
  });
});

test('#toCallerError hides every protected imp from an event’s reader', () => {
  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
    ],
  });

  expect(toCallerError(error, null)).toMatchObject({
    data: { protected: [], protectedHidden: 1 },
  });
});

test('#toCallerError passes an error with nothing to hide as it is', () => {
  const error = new Error('boom');

  const viewer = { principal: buildMockPrincipal(), nowMs: 1_000_000 };

  expect(toCallerError(error, viewer)).toBe(error);
});

test.each([
  { title: 'its own imp', id: 'oak', hidden: false, expected: true },
  { title: 'a hidden claim on its own imp', id: 'oak', hidden: true, expected: false },
  { title: 'another imp with the same name', id: 'elm', hidden: false, expected: false },
])('#buildCallerAccess gives a self grant the expected visibility of $title', (row) => {
  const caller = buildMockPrincipal({ impId: 'oak', grants: [{ scope: 'read', on: 'self' }] });
  const target = buildMockImpAttributes({ id: row.id, name: 'garden' });
  const visible = buildCallerAccess(caller).canSee({ ...target, isHidden: row.hidden }, 1);

  expect(visible).toBe(row.expected);
});

test('#buildCallerAccess preserves the reason and closest grant for a reader denied exec', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: 'all' }] });
  const refused = buildCallerAccess(caller).decideImp(buildMockImpAttributes(), 'exec', 1);

  expect(refused).toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'scope', closest: { scope: 'read', on: 'all' } },
  });
});

test.each([
  { title: 'a host manager', scope: 'manage', on: 'all', nowMs: 1, expected: true },
  { title: 'a scoped manager', scope: 'manage', on: 'self', nowMs: 1, expected: false },
  { title: 'a host executor', scope: 'exec', on: 'all', nowMs: 1, expected: false },
  { title: 'an expired manager', scope: 'manage', on: 'all', nowMs: 2, expected: false },
] as const)('#buildCallerAccess checks host management for $title', (row) => {
  const caller = buildMockPrincipal({ expiresAt: 2, grants: [{ scope: row.scope, on: row.on }] });
  const manager = buildCallerAccess(caller).isHostManager(row.nowMs);

  expect(manager).toBe(row.expected);
});
