import { expect, test } from 'bun:test';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { isImpVisible } from '../../services/access/principal/is-imp-visible';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { createReadTicketHolder } from './create-read-ticket-holder';

function setupTest() {
  const store = {
    callers: new Map<string, ReturnType<typeof buildMockPrincipal>>(),
    records: new Map<string, ReturnType<typeof buildMockImpRecord>>(),
  };

  const readTicketHolder = createReadTicketHolder({
    tokens: { readByID: (id) => store.callers.get(id) ?? null },
    imps: { readImpRecord: (reference) => Promise.resolve(store.records.get(reference)) },
    canExec: (caller, imp, nowMs) => isImpVisible(caller, toImpAttributes(imp), 'exec', nowMs),
    now: () => 1_000_000,
  });

  return { store, readTicketHolder };
}

test('it gives the holder the principal as its token stands now', async () => {
  const ctx = setupTest();

  const issuedTo = buildMockPrincipal({
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    credentialId: 'token-a',
  });

  const current = buildMockPrincipal({
    grants: [{ scope: 'exec', on: { names: ['dev-*', 'box'] } }],
    credentialId: 'token-a',
  });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('id-dev-a', buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-a', principal: issuedTo });

  expect(holder).toStrictEqual({ impId: 'id-dev-a', principal: current });
});

test('it refuses a ticket once the grant of its token no longer covers the imp', async () => {
  const ctx = setupTest();

  const issuedTo = buildMockPrincipal({
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    credentialId: 'token-a',
  });

  const current = buildMockPrincipal({
    grants: [{ scope: 'exec', on: { names: ['prod-*'] } }],
    credentialId: 'token-a',
  });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('id-dev-a', buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-a', principal: issuedTo });

  expect(holder).toBeNull();
});

test('it refuses a ticket once the scope of its token drops below exec', async () => {
  const ctx = setupTest();

  const issuedTo = buildMockPrincipal({
    grants: [{ scope: 'exec', on: 'all' }],
    credentialId: 'token-a',
  });

  const current = buildMockPrincipal({
    grants: [{ scope: 'read', on: 'all' }],
    credentialId: 'token-a',
  });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('id-dev-a', buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-a', principal: issuedTo });

  expect(holder).toBeNull();
});

test('it refuses a ticket for an imp that no longer exists, though the grant covers its name', async () => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    credentialId: 'token-a',
  });

  ctx.store.callers.set('token-a', principal);

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-gone', principal });

  expect(holder).toBeNull();
});

test('it refuses a ticket whose token is gone', async () => {
  const ctx = setupTest();

  const principal = buildMockPrincipal({
    grants: [{ scope: 'exec', on: 'all' }],
    credentialId: 'token-a',
  });

  ctx.store.records.set('id-dev-a', buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-a', principal });

  expect(holder).toBeNull();
});

test('it refuses a ticket for an imp that became hidden after issue', async () => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }], kind: 'tailnet' });

  ctx.store.records.set(
    'id-dev-a',
    buildMockImpRecord({
      id: 'id-dev-a',
      name: 'dev-a',
      claim: {
        ownerMay: 'keep',
        isHidden: true,
        refusal: { kind: 'refused', code: 'MOVING', message: 'Held by another operation.' },
      },
    }),
  );

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-a', principal });

  expect(holder).toBeNull();
});

test('it keeps the principal of a ticket that has no token', async () => {
  const ctx = setupTest();
  const principal = buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }], kind: 'tailnet' });

  ctx.store.records.set('id-dev-a', buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-a', principal });

  expect(holder).toStrictEqual({ impId: 'id-dev-a', principal });
});

test('it keeps the grant of an OAuth principal that its approving token stands behind', async () => {
  const ctx = setupTest();

  const approver = buildMockPrincipal({
    grants: [{ scope: 'manage', on: 'all' }],
    credentialId: 'token-a',
  });

  const principal = buildMockPrincipal({
    credentialId: 'grant-1',
    revokedBy: ['grant-1', 'token-a'],
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    kind: 'oauth',
  });

  ctx.store.callers.set('token-a', approver);
  ctx.store.records.set('id-dev-a', buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }));
  ctx.store.records.set('id-prod', buildMockImpRecord({ id: 'id-prod', name: 'prod' }));

  const inside = await ctx.readTicketHolder({ impId: 'id-dev-a', principal });
  const outside = await ctx.readTicketHolder({ impId: 'id-prod', principal });

  expect(inside).toStrictEqual({ impId: 'id-dev-a', principal });
  expect(outside).toBeNull();
});

test('it refuses a ticket of a dashboard session that has expired, though its token never expires', async () => {
  const ctx = setupTest();

  const issuedTo = buildMockPrincipal({
    grants: [{ scope: 'exec', on: 'all' }],
    kind: 'dashboard',
    credentialId: 'token-a',
    expiresAt: 999_999,
  });

  ctx.store.callers.set(
    'token-a',
    buildMockPrincipal({ grants: [{ scope: 'exec', on: 'all' }], credentialId: 'token-a' }),
  );

  ctx.store.records.set('id-dev-a', buildMockImpRecord({ id: 'id-dev-a', name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ impId: 'id-dev-a', principal: issuedTo });

  expect(holder).toBeNull();
});
