import { expect, test } from 'bun:test';
import { buildMockAuthenticated } from '../../test-utils/identity/build-mock-authenticated';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { createReadTicketHolder } from './create-read-ticket-holder';

function setupTest() {
  const store = {
    callers: new Map<string, ReturnType<typeof buildMockAuthenticated>>(),
    records: new Map<string, ReturnType<typeof buildMockImpRecord>>(),
  };

  const readTicketHolder = createReadTicketHolder({
    tokens: { findAuthenticatedById: (id) => store.callers.get(id) ?? null },
    imps: { readImpRecord: (name) => Promise.resolve(store.records.get(name)) },
    now: () => 1_000_000,
  });

  return { store, readTicketHolder };
}

test('it gives the holder the authenticated as its token stands now', async () => {
  const ctx = setupTest();
  const issuedTo = buildMockAuthenticated({ tokenId: 'token-a', scope: 'exec', imps: ['dev-*'] });

  const current = buildMockAuthenticated({
    tokenId: 'token-a',
    scope: 'exec',
    imps: ['dev-*', 'box'],
  });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', ...issuedTo });

  expect(holder).toStrictEqual({ name: 'dev-a', ...current });
});

test('it refuses a ticket once the grant of its token no longer covers the imp', async () => {
  const ctx = setupTest();
  const issuedTo = buildMockAuthenticated({ tokenId: 'token-a', scope: 'exec', imps: ['dev-*'] });
  const current = buildMockAuthenticated({ tokenId: 'token-a', scope: 'exec', imps: ['prod-*'] });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', ...issuedTo });

  expect(holder).toBeNull();
});

test('it refuses a ticket once the scope of its token drops below exec', async () => {
  const ctx = setupTest();
  const issuedTo = buildMockAuthenticated({ tokenId: 'token-a', scope: 'exec', imps: null });
  const current = buildMockAuthenticated({ tokenId: 'token-a', scope: 'read', imps: null });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', ...issuedTo });

  expect(holder).toBeNull();
});

test('it refuses a ticket for an imp that no longer exists, though the grant covers its name', async () => {
  const ctx = setupTest();

  const authenticated = buildMockAuthenticated({
    tokenId: 'token-a',
    scope: 'exec',
    imps: ['dev-*'],
  });

  ctx.store.callers.set('token-a', authenticated);

  const holder = await ctx.readTicketHolder({ name: 'dev-gone', ...authenticated });

  expect(holder).toBeNull();
});

test('it refuses a ticket whose token is gone', async () => {
  const ctx = setupTest();
  const authenticated = buildMockAuthenticated({ tokenId: 'token-a', scope: 'exec', imps: null });

  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', ...authenticated });

  expect(holder).toBeNull();
});

test('it keeps the authenticated of a ticket that has no token', async () => {
  const ctx = setupTest();

  const authenticated = buildMockAuthenticated({
    kind: 'dashboard',
    tokenId: null,
    scope: 'exec',
    imps: null,
  });

  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', ...authenticated });

  expect(holder).toStrictEqual({ name: 'dev-a', ...authenticated });
});

test('it keeps the grant of an OAuth authenticated that its approving token stands behind', async () => {
  const ctx = setupTest();
  const approver = buildMockAuthenticated({ tokenId: 'token-a', scope: 'manage', imps: null });

  const authenticated = buildMockAuthenticated({
    kind: 'oauth',
    tokenId: 'token-a',
    grantId: 'grant-1',
    scope: 'exec',
    imps: ['dev-*'],
  });

  ctx.store.callers.set('token-a', approver);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));
  ctx.store.records.set('prod', buildMockImpRecord({ name: 'prod' }));

  const inside = await ctx.readTicketHolder({ name: 'dev-a', ...authenticated });
  const outside = await ctx.readTicketHolder({ name: 'prod', ...authenticated });

  expect(inside).toStrictEqual({ name: 'dev-a', ...authenticated });
  expect(outside).toBeNull();
});

test('it refuses a ticket of a dashboard session that has expired, though its token never expires', async () => {
  const ctx = setupTest();

  const issuedTo = buildMockAuthenticated({
    kind: 'dashboard',
    tokenId: 'token-a',
    scope: 'exec',
    imps: null,
    expiresAt: 999_999,
  });

  ctx.store.callers.set(
    'token-a',
    buildMockAuthenticated({ tokenId: 'token-a', scope: 'exec', imps: null }),
  );

  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', ...issuedTo });

  expect(holder).toBeNull();
});
