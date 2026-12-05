import { expect, test } from 'bun:test';
import { ACCESS_POLICY } from '../identity/auth/access-policy';
import type { ImpRecord } from '../platform/db/list-imps';
import { toPrincipal } from '../platform/principal/to-principal';
import { buildMockCaller } from '../test-utils/identity/build-mock-caller';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { requireCallAccess } from './require-call-access';

function setupTest(imps: readonly ImpRecord[] = []) {
  const reads: string[] = [];

  const run = (procedure: string, caller: ReturnType<typeof buildMockCaller>, input: unknown) =>
    requireCallAccess(
      {
        procedure,
        access: ACCESS_POLICY[procedure] ?? null,
        principal: toPrincipal(caller, 'h1'),
        input,
      },
      {
        readImp: (name) => {
          reads.push(name);

          return Promise.resolve(imps.find((imp) => imp.name === name));
        },
        readSecretGeneration: () => Promise.resolve(null),
        readImage: () => Promise.resolve(undefined),
        now: () => 0,
      },
    );

  return { run, reads };
}

test('it refuses a manage call on an imp the caller reads, with the read grant as the closest', () => {
  const ctx = setupTest([buildMockImpRecord({ name: 'dev-a' })]);
  const caller = buildMockCaller({ scope: 'read', imps: ['dev-*'] });

  expect(ctx.run('imps.destroy', caller, { name: 'dev-a' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'scope', closest: { scope: 'read', on: { names: ['dev-*'] } } },
  });
});

test.each([['imps.get'], ['imps.destroy']])(
  'it fails %s on an imp no grant reaches with the error of a name that does not exist',
  (procedure) => {
    const hidden = setupTest([buildMockImpRecord({ name: 'prod-a' })]);
    const absent = setupTest();
    const caller = buildMockCaller({ scope: 'manage', imps: ['dev-*'] });

    const expected = {
      code: 'NOT_FOUND',
      message: 'imp prod-a not found',
      data: { kind: 'imp', name: 'prod-a' },
    };

    expect(hidden.run(procedure, caller, { name: 'prod-a' })).rejects.toMatchObject(expected);
    expect(absent.run(procedure, caller, { name: 'prod-a' })).rejects.toMatchObject(expected);
  },
);

test('it lets a manage caller with patterns expose an imp inside them', () => {
  const ctx = setupTest([buildMockImpRecord({ name: 'dev-a' })]);
  const caller = buildMockCaller({ scope: 'manage', imps: ['dev-*'] });

  expect(ctx.run('imps.expose', caller, { name: 'dev-a' })).resolves.toBeUndefined();
});

test('it refuses an exec caller an expose of an imp it sees', () => {
  const ctx = setupTest([buildMockImpRecord({ name: 'dev-a' })]);
  const caller = buildMockCaller({ scope: 'exec', imps: ['dev-*'] });

  expect(ctx.run('imps.expose', caller, { name: 'dev-a' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'scope' },
  });
});

test.each([['networks.join'], ['networks.leave']])(
  'it lets a manage caller with patterns change the network of an imp inside them with %s',
  (procedure) => {
    const ctx = setupTest([buildMockImpRecord({ name: 'dev-a' })]);
    const caller = buildMockCaller({ scope: 'manage', imps: ['dev-*'] });

    expect(ctx.run(procedure, caller, { network: 'lab', name: 'dev-a' })).resolves.toBeUndefined();
  },
);

test('it refuses a call with no access rule to every caller', () => {
  const ctx = setupTest();

  expect(ctx.run('imps.someday', buildMockCaller(), {})).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'this call has no access rule',
  });
});

test('it refuses a host-wide call to a caller with patterns, with no closest grant', () => {
  const ctx = setupTest();
  const caller = buildMockCaller({ scope: 'manage', imps: ['dev-*'] });

  expect(ctx.run('secrets.add', caller, {})).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: `token ${caller.name} is limited to some imps; this call is host-wide`,
    data: { reason: null, closest: null },
  });
});

test('it reads the imp a call names once', async () => {
  const ctx = setupTest([buildMockImpRecord({ name: 'dev-a' })]);

  await ctx.run('imps.sleep', buildMockCaller({ scope: 'manage', imps: null }), { name: 'dev-a' });

  expect(ctx.reads).toStrictEqual(['dev-a']);
});

test('it fails a read caller destroying a missing name inside its patterns as not found', () => {
  const ctx = setupTest();
  const caller = buildMockCaller({ scope: 'read', imps: ['dev-*'] });

  expect(ctx.run('imps.destroy', caller, { name: 'dev-gone' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'dev-gone' },
  });
});

test.each([
  ['imps.create', {}],
  ['imps.sleep', {}],
  ['images.add', { ref: `registry.test/team/app@sha256:${'a'.repeat(64)}` }],
])('it refuses %s with no name to a caller whose pattern is *', (procedure, input) => {
  const ctx = setupTest();

  const caller = buildMockCaller({
    scope: 'manage',
    imps: ['*'],
    imageRefPrefix: 'registry.test/team/',
  });

  expect(ctx.run(procedure, caller, input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'imp_out_of_scope' },
  });
});

test('it lets a caller with no imp limit create an imp with no name', () => {
  const ctx = setupTest();
  const caller = buildMockCaller({ scope: 'manage', imps: null });

  expect(ctx.run('imps.create', caller, {})).resolves.toBeUndefined();
});
