import { expect, test } from 'bun:test';
import { formatHostLabel } from '@impz/api';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import type { Imp } from '../../core/write-imp/imp';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildCredentialHash } from './build-credential-hash';
import { createPublicRequests } from './create-public-requests';
import { buildMockExposure } from './test-utils/build-mock-exposure';
import { createTestExposureStore } from './test-utils/create-test-exposure-store';
import type { Exposure } from './types';

function setupTest() {
  const clock = createFakeClock();

  const imps = new Map<string, Imp>();
  const exposures = new Map<string, Exposure | null>();

  const requests = createPublicRequests({
    findKnownLabel: (label) => {
      const service = label.startsWith('web--') ? 'web' : null;
      const name = service === null ? label : label.slice('web--'.length);
      const imp = [...imps.values()].find((candidate) => formatHostLabel(candidate) === name);

      return imp === undefined
        ? null
        : {
            label,
            id: imp.id,
            service,
            isStill: (current) => formatHostLabel(current) === name,
          };
    },
    nowMs: clock.now,
    readImp: (id) => Promise.resolve(imps.get(id) ?? null),
    readExposure: (id) => Promise.resolve(exposures.get(id) ?? null),
  });

  const visit = (label: string, authorization?: string) =>
    requests.routing.readRoute(
      label,
      new Request(`https://${label}.imp.test/`, {
        headers: authorization === undefined ? {} : { authorization },
      }),
    );

  return {
    clock,
    imps,
    exposures,
    ...requests,
    visit,
    visitTimes: (count: number, label: string, authorization?: string) =>
      Promise.all(Array.from({ length: count }, () => visit(label, authorization))),
  };
}

test('it gives no route for an imp that is not public, whatever the request carries', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.imps.set(imp.id, imp);

  const route = await ctx.visit('web', 'Bearer anything');

  expect(route).toStrictEqual({ kind: 'none', hint: 'No public imp here.' });
});

test('it tells a stranger the same for no imp as for one that is not public', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.imps.set(imp.id, imp);

  const privateRoute = await ctx.visit('web');
  const missingRoute = await ctx.visit('nope');

  expect(missingRoute).toStrictEqual(privateRoute);
});

test('it never serves a service or the API', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'dev', project: null });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));

  const service = await ctx.visit('web--dev');
  const api = await ctx.routing.readRoute(null, new Request('https://imp.test/'));

  const redirects = await Promise.all([
    ctx.routing.mayRedirect('dev'),
    ctx.routing.mayRedirect('web--dev'),
    ctx.routing.mayRedirect(null),
  ]);

  expect([service.kind, api.kind, redirects]).toStrictEqual(['none', 'none', [true, false, false]]);
});

test.each([
  {
    auth: 'token',
    user: null,
    authorization: 'Bearer secret',
    dropsAuthorization: true,
  },
  {
    auth: 'basic',
    user: 'ann',
    authorization: `Basic ${Buffer.from('ann:secret').toString('base64')}`,
    dropsAuthorization: true,
  },
  { auth: 'none', user: null, authorization: 'Bearer for-the-imp', dropsAuthorization: false },
] as const)('it routes a visitor of a public imp with auth $auth to it, by ID', async (row) => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'pr-142', project: 'shop' });

  ctx.imps.set(imp.id, imp);

  ctx.exposures.set(imp.id, {
    auth: row.auth,
    user: row.user,
    hash: row.auth === 'none' ? null : buildCredentialHash('secret'),
  });

  const route = await ctx.visit('pr-142--shop', row.authorization);

  expect(route).toStrictEqual({
    kind: 'imp',
    label: 'pr-142--shop',
    id: imp.id,
    service: null,
    isStill: expect.toBeFunction(),
    by: expect.toBeFunction(),
    visitor: 'public',
    dropsAuthorization: row.dropsAuthorization,
    keepsForwardedHost: false,
    until: expect.any(AbortSignal),
    release: expect.toBeFunction(),
  });
});

test.each([
  ['token', 'Bearer realm="pr-142--shop", charset="UTF-8"', undefined],
  ['token', 'Bearer realm="pr-142--shop", charset="UTF-8"', 'Bearer wrong'],
  ['basic', 'Basic realm="pr-142--shop", charset="UTF-8"', undefined],
  ['basic', 'Basic realm="pr-142--shop", charset="UTF-8"', 'Bearer wrong'],
] as const)('it asks a visitor for the %s with %s, given %p', async (auth, challenge, given) => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'pr-142', project: 'shop' });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth }));

  const route = await ctx.visit('pr-142--shop', given);

  expect(route).toStrictEqual({ kind: 'unauthorized', challenge });
});

test('it limits sign-ins after 20 failures', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'token', user: null }));

  const failures = await ctx.visitTimes(20, 'web', 'Bearer wrong');
  const route = await ctx.visit('web', 'Bearer wrong');

  expect(new Set(failures.map((failure) => failure.kind))).toStrictEqual(new Set(['unauthorized']));

  expect(route).toStrictEqual({
    kind: 'limited',
    detail: 'Too many failed sign-ins; try again later.',
    retryAfterS: 3,
  });
});

test('it routes the right credential, and asks a visitor with none, after the failure limit is hit', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, { auth: 'token', user: null, hash: buildCredentialHash('secret') });

  await ctx.visitTimes(21, 'web', 'Bearer wrong');

  const right = await ctx.visit('web', 'Bearer secret');
  const none = await ctx.visit('web');

  expect([right.kind, none.kind]).toStrictEqual(['imp', 'unauthorized']);
});

test('it counts no failure for requests with no credential', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure());

  await ctx.visitTimes(50, 'web');

  const route = await ctx.visit('web', 'Bearer wrong');

  expect(route.kind).toBe('unauthorized');
});

test('it wakes a sleeping imp 10 times in a burst, and once more 6 seconds later', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null, state: 'sleeping' });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));

  const burst = await ctx.visitTimes(10, 'web');
  const limited = await ctx.visit('web');

  ctx.clock.advance(6000);

  const later = await ctx.visit('web');

  expect(new Set(burst.map((route) => route.kind))).toStrictEqual(new Set(['imp']));

  expect(limited).toStrictEqual({
    kind: 'limited',
    detail: 'This site woke too often; try again later.',
    retryAfterS: 6,
  });

  expect(later.kind).toBe('imp');
});

test('it routes a running imp once the wake limit is hit', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null, state: 'sleeping' });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));

  await ctx.visitTimes(11, 'web');

  ctx.imps.set(imp.id, { ...imp, state: 'running' });

  const route = await ctx.visit('web');

  expect(route.kind).toBe('imp');
});

test('it limits the 65th open request to one imp', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));

  await ctx.visitTimes(64, 'web');

  const route = await ctx.visit('web');

  expect(route).toStrictEqual({
    kind: 'limited',
    detail: 'Too many open requests to this site.',
    retryAfterS: 1,
  });
});

test('it frees one open slot for a release, however often it runs', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));

  const [first] = await ctx.visitTimes(64, 'web');

  invariant(first?.kind === 'imp' && first.release !== undefined);

  first.release();
  first.release();

  const routes = await ctx.visitTimes(2, 'web');

  expect(routes.map((route) => route.kind).toSorted()).toStrictEqual(['imp', 'limited']);
});

test('it gives back the open slot of a wake it limits', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null, state: 'sleeping' });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));

  await ctx.visitTimes(11, 'web');

  ctx.imps.set(imp.id, { ...imp, state: 'running' });

  const routes = await ctx.visitTimes(54, 'web');

  expect(new Set(routes.map((route) => route.kind))).toStrictEqual(new Set(['imp']));
});

test('it takes no wake and no open slot to redirect plain http', async () => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null, state: 'sleeping' });

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));

  const redirects = await Promise.all(
    Array.from({ length: 100 }, () => ctx.routing.mayRedirect('web')),
  );

  const routes = await ctx.visitTimes(10, 'web');

  expect(redirects).toSatisfyAll((mayRedirect: boolean) => mayRedirect);
  expect(new Set(routes.map((route) => route.kind))).toStrictEqual(new Set(['imp']));
});

test('it ends the open requests of an imp, and no others', async () => {
  const ctx = setupTest();
  const web = buildMockCoreImp({ id: 'imp-web', name: 'web', project: null });
  const docs = buildMockCoreImp({ id: 'imp-docs', name: 'docs', project: null });

  for (const imp of [web, docs]) {
    ctx.imps.set(imp.id, imp);
    ctx.exposures.set(imp.id, buildMockExposure({ auth: 'none', user: null, hash: null }));
  }

  const first = await ctx.visit('web');
  const second = await ctx.visit('web');
  const other = await ctx.visit('docs');

  ctx.endRequests(web.id);

  const later = await ctx.visit('web');

  const hasEnded = [first, second, other, later].map(
    (route) => route.kind === 'imp' && route.until?.aborted,
  );

  expect(hasEnded).toStrictEqual([true, true, false, false]);
});

test.each([
  [
    'admits a waiting visitor of an imp whose exposure is as it was',
    { auth: 'basic', user: 'ann', hash: buildCredentialHash('secret') },
    undefined,
  ],
  ['refuses a waiting visitor of an imp that was taken off the internet', null, 'NOT_FOUND'],
  [
    'refuses a waiting visitor of an imp that got another credential',
    { auth: 'token', user: null, hash: buildCredentialHash('next') },
    'NOT_FOUND',
  ],
  [
    'refuses a waiting visitor of an imp that got another user',
    { auth: 'basic', user: 'bob', hash: buildCredentialHash('secret') },
    'NOT_FOUND',
  ],
  [
    'refuses a waiting visitor of an imp that was opened to everyone',
    { auth: 'none', user: null, hash: null },
    'NOT_FOUND',
  ],
] as const)('it %s', async (_title, next, code) => {
  const ctx = setupTest();
  const imp = buildMockCoreImp({ name: 'web', project: null });
  const before = { auth: 'basic', user: 'ann', hash: buildCredentialHash('secret') } as const;

  ctx.imps.set(imp.id, imp);
  ctx.exposures.set(imp.id, before);

  const route = await ctx.visit('web', `Basic ${Buffer.from('ann:secret').toString('base64')}`);

  invariant(route.kind === 'imp' && route.by !== undefined);

  const by = route.by;

  const database = await createTestDatabase();
  const exposures = await createTestExposureStore(database.db);

  const transactions = exposures.transactions;

  ctx.exposures.set(imp.id, next);

  const refusal = await transactions.transact((trx) => by(trx, imp));

  expect(refusal?.code).toBe(code);
});
