import { expect, test } from 'bun:test';
import { checkAccess } from '../../services/access/check-access';
import { isHostManager } from '../../services/access/principal/is-host-manager';
import { toCallerError } from '../../services/access/to-caller-error';
import { buildMockImpAttributes } from '../../test-utils/identity/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildStubExecBackend } from '../../test-utils/imps/build-stub-exec-backend';
import { buildStubAgentExecStream } from '../../test-utils/vm/build-stub-agent-exec-stream';
import { buildRamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import { buildGrantedBackend } from './exec-grant';

function setupTest() {
  const records = [
    buildMockImpRecord({ id: 'id-a', name: 'a' }),
    buildMockImpRecord({ id: 'id-b', name: 'b' }),
    buildMockImpRecord({ id: 'id-dev', name: 'dev' }),
    buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }),
    buildMockImpRecord({ id: 'id-prod', name: 'prod' }),
  ];

  return {
    view: {
      access: { checkAccess, isHostManager, toCallerError },
      now: () => 1_000_000,
      imps: {
        readImpRecord: (reference: string) =>
          Promise.resolve(
            records.find((record) => record.name === reference || record.id === reference),
          ),
      },
    },
  };
}

test('it opens an exec in an imp the token may exec in', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });

  const granted = buildGrantedBackend(
    stub.backend,
    { principal: buildMockPrincipal(), impId: null },
    ctx.view,
  );

  await expect(granted.openExec('a', { argv: ['true'], tty: false })).toResolve();

  expect(stub.opens).toStrictEqual([
    { kind: 'exec', name: 'a', request: { argv: ['true'], tty: false }, feature: undefined },
  ]);
});

test("it opens an exec in a ticket's own imp", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(granted.openExec('a', { argv: ['true'], tty: false })).toResolve();

  expect(stub.opens).toStrictEqual([
    { kind: 'exec', name: 'a', request: { argv: ['true'], tty: false }, feature: undefined },
  ]);
});

test("it attaches to a session in a ticket's own imp", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ attach: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(granted.openAttach('a', { session: 'main' })).toResolve();

  expect(stub.opens).toStrictEqual([{ kind: 'attach', name: 'a', request: { session: 'main' } }]);
});

test("it opens an exec in a ticket's own imp by the imp's ID", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(granted.openExec('id-a', { argv: ['true'], tty: false })).toResolve();
});

test("it refuses an exec in an imp other than the ticket's", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(granted.openExec('b', { argv: ['true'], tty: false })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'the exec ticket is for another imp',
  });

  expect(stub.opens).toStrictEqual([]);
});

test("it refuses an attach in an imp other than the ticket's", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(granted.openAttach('b', { session: 'main' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'the exec ticket is for another imp',
  });

  expect(stub.opens).toStrictEqual([]);
});

test('it checks a ticket against the imp an exec opens on, not the imp its name holds now', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(
    granted.openExec('b', { argv: ['true'], tty: false }, undefined, {
      kind: 'resolved',
      imp: { id: 'id-a', project: null, name: 'a' },
    }),
  ).toResolve();
});

test("it refuses a ticket an exec that opens on another imp than the ticket's, whatever the name holds now", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(
    granted.openExec('a', { argv: ['true'], tty: false }, undefined, {
      kind: 'resolved',
      imp: { id: 'id-b', project: null, name: 'b' },
    }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'the exec ticket is for another imp',
  });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses an attach on an imp that its name no longer reaches, for a ticket', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(
    granted.openAttach('a', { session: 'main' }, { kind: 'none', name: 'a' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'imp a not found' });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses an exec on a socket with no grant', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const granted = buildGrantedBackend(stub.backend, undefined, ctx.view);

  await expect(granted.openExec('a', { argv: ['true'], tty: false })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'the exec socket was not authorized',
  });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses an exec for a read token', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'read', on: 'all' }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(granted.openExec('dev-a', { argv: ['true'], tty: false })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: `token ${principal.display} may not exec in imp dev-a`,
  });

  expect(stub.opens).toStrictEqual([]);
});

test("it refuses an attach outside a patterned token's imps", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: { names: ['dev-*'] } }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(granted.openAttach('prod', { session: 'main' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'imp prod not found',
  });

  expect(stub.opens).toStrictEqual([]);
});

test("it opens an exec in one of a patterned token's imps", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: { names: ['dev-*'] } }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(granted.openExec('dev-a', { argv: ['true'], tty: false })).toResolve();

  expect(stub.opens).toStrictEqual([
    { kind: 'exec', name: 'dev-a', request: { argv: ['true'], tty: false }, feature: undefined },
  ]);
});

test("it refuses a tool on a ticket's own imp", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-a' }, ctx.view);

  await expect(
    granted.openExec(
      'a',
      { argv: ['/run/imp/sys/imp-agent', 'tar', 'create', '/etc'], tty: false, user: 'root' },
      'cp',
    ),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'an exec ticket cannot run a tool' });

  expect(stub.opens).toStrictEqual([]);
});

test('it opens a tool with its feature for a manage token', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('a', { argv: ['tar'], tty: false, user: 'root' }, 'cp'),
  ).toResolve();

  expect(stub.opens).toStrictEqual([
    {
      kind: 'exec',
      name: 'a',
      request: { argv: ['tar'], tty: false, user: 'root' },
      feature: 'cp',
    },
  ]);
});

test('it refuses a tool for a read token', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'read', on: 'all' }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('a', { argv: ['tar'], tty: false, user: 'root' }, 'cp'),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: `token ${principal.display} may not exec in imp a`,
  });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses a tool for an exec token', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('a', { argv: ['tar'], tty: false, user: 'root' }, 'cp'),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: `token ${principal.display} needs scope manage to copy as root`,
  });

  expect(stub.opens).toStrictEqual([]);
});

test("it refuses a tool outside a patterned manage token's imps", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('prod', { argv: ['tar'], tty: false, user: 'root' }, 'cp'),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'imp prod not found',
  });

  expect(stub.opens).toStrictEqual([]);
});

test("it opens a tool in one of a patterned manage token's imps", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('dev-a', { argv: ['tar'], tty: false, user: 'root' }, 'cp'),
  ).toResolve();

  expect(stub.opens).toStrictEqual([
    {
      kind: 'exec',
      name: 'dev-a',
      request: { argv: ['tar'], tty: false, user: 'root' },
      feature: 'cp',
    },
  ]);
});

test("it names only the imps the caller may manage in an exec's refused boot", async () => {
  const ctx = setupTest();

  const stub = buildStubExecBackend({
    exec: buildRamBudgetError({
      budgetMib: 800,
      usedMib: 600,
      requestedMib: 300,
      protected: [
        {
          name: 'dev-b',
          ramMib: 300,
          leased: true,
          busy: false,
          attributes: buildMockImpAttributes({ name: 'dev-b' }),
        },
        {
          name: 'prod',
          ramMib: 300,
          leased: false,
          busy: true,
          attributes: buildMockImpAttributes({ name: 'prod' }),
        },
      ],
    }),
  });

  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(granted.openExec('dev-a', { argv: ['true'], tty: false })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      neededMib: 100,
      protected: [{ name: 'dev-b', ramMib: 300, leased: true, busy: false }],
      protectedHidden: 1,
    },
  });
});

test("it names only the imps the caller may manage in an attach's refused boot", async () => {
  const ctx = setupTest();

  const stub = buildStubExecBackend({
    attach: buildRamBudgetError({
      budgetMib: 800,
      usedMib: 600,
      requestedMib: 300,
      protected: [
        {
          name: 'dev-b',
          ramMib: 300,
          leased: true,
          busy: false,
          attributes: buildMockImpAttributes({ name: 'dev-b' }),
        },
        {
          name: 'prod',
          ramMib: 300,
          leased: false,
          busy: true,
          attributes: buildMockImpAttributes({ name: 'prod' }),
        },
      ],
    }),
  });

  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(granted.openAttach('dev-a', { session: 'main' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      protected: [{ name: 'dev-b', ramMib: 300, leased: true, busy: false }],
      protectedHidden: 1,
    },
  });
});

test('it passes a failure that hides no imps through unchanged', async () => {
  const ctx = setupTest();

  const failure = new Error('dev is stopped');

  const stub = buildStubExecBackend({ exec: failure });

  const granted = buildGrantedBackend(
    stub.backend,
    { principal: buildMockPrincipal(), impId: null },
    ctx.view,
  );

  await expect(granted.openExec('dev', { argv: ['true'], tty: false })).rejects.toBe(failure);
});

test('it opens an exec in the agent for a host-wide manage token', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: 'all' }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec'),
  ).toResolve();

  expect(stub.opens).toStrictEqual([
    {
      kind: 'exec',
      name: 'dev',
      request: { argv: ['sh'], tty: true, outer: true },
      feature: 'outer-exec',
    },
  ]);
});

test('it refuses an exec in the agent for an exec token', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec'),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: `token ${principal.display} needs host-wide scope manage to exec in the agent`,
  });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses an exec in the agent for a manage token limited to some imps', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev'] } }] });
  const granted = buildGrantedBackend(stub.backend, { principal, impId: null }, ctx.view);

  await expect(
    granted.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec'),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: `token ${principal.display} needs host-wide scope manage to exec in the agent`,
  });

  expect(stub.opens).toStrictEqual([]);
});

test("it refuses an exec in the agent on a ticket's own imp", async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();

  const principal = buildMockPrincipal({
    grants: [{ scope: 'manage', on: 'all' }],
    kind: 'dashboard',
  });

  const granted = buildGrantedBackend(stub.backend, { principal, impId: 'id-dev' }, ctx.view);

  await expect(
    granted.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec'),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'an exec ticket cannot run an exec in the agent',
  });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses an exec in the agent on a socket with no grant', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const granted = buildGrantedBackend(stub.backend, undefined, ctx.view);

  await expect(
    granted.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec'),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'the exec socket was not authorized' });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses an exec in an imp outside the grant the same way as in a missing one', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: { names: ['dev-*'] } }] });
  const existing = buildMockImpRecord({ name: 'prod' });

  const refusals = await Promise.all(
    [existing, undefined].map((record) =>
      buildGrantedBackend(
        stub.backend,
        { principal, impId: null },
        { ...ctx.view, imps: { readImpRecord: () => Promise.resolve(record) } },
      )
        .openExec('prod', { argv: ['true'], tty: false })
        .catch((error: unknown) => error),
    ),
  );

  expect(refusals).toMatchObject([
    { code: 'NOT_FOUND', message: 'imp prod not found' },
    { code: 'NOT_FOUND', message: 'imp prod not found' },
  ]);

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses an exec in an imp in a project for a name-only grant', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: { names: ['dev-*'] } }] });
  const hidden = buildMockImpRecord({ name: 'dev-a', project: 'web' });

  const granted = buildGrantedBackend(
    stub.backend,
    { principal, impId: null },
    { ...ctx.view, imps: { readImpRecord: () => Promise.resolve(hidden) } },
  );

  await expect(granted.openExec('dev-a', { argv: ['true'], tty: false })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  expect(stub.opens).toStrictEqual([]);
});

test('it refuses a tool in an imp in a project for a patterned manage token', async () => {
  const ctx = setupTest();
  const stub = buildStubExecBackend();
  const principal = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });
  const hidden = buildMockImpRecord({ name: 'dev-a', project: 'web' });

  const granted = buildGrantedBackend(
    stub.backend,
    { principal, impId: null },
    { ...ctx.view, imps: { readImpRecord: () => Promise.resolve(hidden) } },
  );

  await expect(
    granted.openExec('dev-a', { argv: ['tar'], tty: false, user: 'root' }, 'cp'),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(stub.opens).toStrictEqual([]);
});
