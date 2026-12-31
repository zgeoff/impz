import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildMockPublicImp } from '../../../test-utils/network/build-mock-public-imp';
import { buildMockStoredPublicAuth } from '../../../test-utils/network/build-mock-stored-public-auth';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedImpExposure } from '../../../test-utils/platform/seed-imp-exposure';
import { seedProjectImp } from '../../../test-utils/platform/seed-project-imp';
import { readPublicImp } from '../../db/read-public-imp';
import { buildCredentialHash, createPublicRoute } from './build-credential-hash';
import { createPublicLimits } from './public-limits';

test('#buildCredentialHash keeps the sha256 of the credential, not the credential', () => {
  // the sha256 of the credential in base64url, as `openssl dgst -sha256` gives it
  expect(buildCredentialHash('a:password:with:colons')).toBe(
    'Kxv9fUjDPFSK2V8fCksiazKmCViVet1wbpXvRf0AkUc',
  );
});

test('#createPublicRoute gives no route for an imp that is not public, whatever the request carries', async () => {
  const route = createPublicRoute(
    () => Promise.resolve(undefined),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', { headers: { authorization: 'Bearer anything' } }),
  );

  expect(answer).toBeNull();
});

test('#createPublicRoute routes basic auth whose password holds colons, split at the first colon', async () => {
  const stored = buildMockStoredPublicAuth({
    user: 'ann',
    hash: buildCredentialHash('a:password:with:colons'),
  });

  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', {
      headers: {
        authorization: `Basic ${Buffer.from('ann:a:password:with:colons').toString('base64')}`,
      },
    }),
  );

  expect(answer).toStrictEqual({
    kind: 'imp',
    label: 'web',
    id: imp.id,
    service: null,
    isStill: expect.toBeFunction(),
    visitor: 'public',
    dropsAuthorization: true,
    keepsForwardedHost: false,
    release: expect.toBeFunction(),
  });
});

test('#createPublicRoute takes the basic scheme in lowercase', async () => {
  const stored = buildMockStoredPublicAuth({ user: 'ann', hash: buildCredentialHash('secret') });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', {
      headers: { authorization: `basic ${Buffer.from('ann:secret').toString('base64')}` },
    }),
  );

  expect(answer?.kind).toBe('imp');
});

test.each([
  ['Basic', 'a scheme with no value'],
  ['Basic !!!', 'a value that is not base64 of a user and password'],
  [`Basic ${Buffer.from('no colon').toString('base64')}`, 'a value with no colon'],
  [`Basic ${Buffer.from('bob:secret').toString('base64')}`, 'another user'],
  [`Basic ${Buffer.from('ann:wrong').toString('base64')}`, 'a wrong password'],
  ['Bearer secret', 'a bearer token'],
])('#createPublicRoute challenges basic auth given %s, %s', async (authorization) => {
  const stored = buildMockStoredPublicAuth({ user: 'ann', hash: buildCredentialHash('secret') });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', { headers: { authorization } }),
  );

  expect(answer).toStrictEqual({
    kind: 'unauthorized',
    challenge: 'Basic realm="web", charset="UTF-8"',
  });
});

test('#createPublicRoute challenges a basic auth imp when the request has no credential', async () => {
  const stored = buildMockStoredPublicAuth();
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route('web', new Request('https://web.imp.test/'));

  expect(answer).toStrictEqual({
    kind: 'unauthorized',
    challenge: 'Basic realm="web", charset="UTF-8"',
  });
});

test('#createPublicRoute routes a token imp given its bearer token', async () => {
  const stored = buildMockStoredPublicAuth({
    auth: 'token',
    user: null,
    hash: buildCredentialHash('app-token'),
  });

  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', { headers: { authorization: 'Bearer app-token' } }),
  );

  expect(answer).toStrictEqual({
    kind: 'imp',
    label: 'web',
    id: imp.id,
    service: null,
    isStill: expect.toBeFunction(),
    visitor: 'public',
    dropsAuthorization: true,
    keepsForwardedHost: false,
    release: expect.toBeFunction(),
  });
});

test('#createPublicRoute challenges a token imp given another token', async () => {
  const stored = buildMockStoredPublicAuth({
    auth: 'token',
    user: null,
    hash: buildCredentialHash('app-token'),
  });

  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', { headers: { authorization: 'Bearer app-tokenx' } }),
  );

  expect(answer).toStrictEqual({
    kind: 'unauthorized',
    challenge: 'Bearer realm="web", charset="UTF-8"',
  });
});

test('#createPublicRoute lets nobody in through a stored hash impd did not write', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'token', user: null, hash: 'short' });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', { headers: { authorization: 'Bearer short' } }),
  );

  expect(answer?.kind).toBe('unauthorized');
});

test('#createPublicRoute passes the authorization header on for an imp without auth', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', { headers: { authorization: 'Bearer app-token' } }),
  );

  expect(answer).toStrictEqual({
    kind: 'imp',
    label: 'web',
    id: imp.id,
    service: null,
    isStill: expect.toBeFunction(),
    visitor: 'public',
    dropsAuthorization: false,
    keepsForwardedHost: false,
    release: expect.toBeFunction(),
  });
});

test('#createPublicRoute limits sign-ins after 20 failures', async () => {
  const stored = buildMockStoredPublicAuth({ user: 'ann', hash: buildCredentialHash('secret') });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  const wrong = `Basic ${Buffer.from('ann:wrong').toString('base64')}`;

  const failures = await Promise.all(
    Array.from({ length: 20 }, () =>
      route('web', new Request('https://web.imp.test/', { headers: { authorization: wrong } })),
    ),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', { headers: { authorization: wrong } }),
  );

  expect(failures).toSatisfyAll(
    (failure: Readonly<{ kind: string }> | null) => failure?.kind === 'unauthorized',
  );

  expect(answer).toStrictEqual({
    kind: 'limited',
    detail: 'Too many failed sign-ins; try again later.',
    retryAfterS: 3,
  });
});

test('#createPublicRoute routes the right credential after the failure limit is hit', async () => {
  const stored = buildMockStoredPublicAuth({ user: 'ann', hash: buildCredentialHash('secret') });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  const wrong = `Basic ${Buffer.from('ann:wrong').toString('base64')}`;

  await Promise.all(
    Array.from({ length: 21 }, () =>
      route('web', new Request('https://web.imp.test/', { headers: { authorization: wrong } })),
    ),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', {
      headers: { authorization: `Basic ${Buffer.from('ann:secret').toString('base64')}` },
    }),
  );

  expect(answer?.kind).toBe('imp');
});

test('#createPublicRoute still challenges a request with no credential after the failure limit is hit', async () => {
  const stored = buildMockStoredPublicAuth({ user: 'ann', hash: buildCredentialHash('secret') });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  const wrong = `Basic ${Buffer.from('ann:wrong').toString('base64')}`;

  await Promise.all(
    Array.from({ length: 21 }, () =>
      route('web', new Request('https://web.imp.test/', { headers: { authorization: wrong } })),
    ),
  );

  const answer = await route('web', new Request('https://web.imp.test/'));

  expect(answer?.kind).toBe('unauthorized');
});

test('#createPublicRoute counts no failure for requests with no credential', async () => {
  const stored = buildMockStoredPublicAuth({ user: 'ann', hash: buildCredentialHash('secret') });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  await Promise.all(
    Array.from({ length: 50 }, () => route('web', new Request('https://web.imp.test/'))),
  );

  const answer = await route(
    'web',
    new Request('https://web.imp.test/', {
      headers: { authorization: `Basic ${Buffer.from('ann:wrong').toString('base64')}` },
    }),
  );

  expect(answer?.kind).toBe('unauthorized');
});

test('#createPublicRoute wakes a sleeping imp 10 times in a burst', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ state: 'sleeping', stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  const answers = await Promise.all(
    Array.from({ length: 10 }, () => route('web', new Request('https://web.imp.test/'))),
  );

  expect(answers).toSatisfyAll(
    (answer: Readonly<{ kind: string }> | null) => answer?.kind === 'imp',
  );
});

test('#createPublicRoute limits the 11th wake of a sleeping imp in a burst', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ state: 'sleeping', stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  await Promise.all(
    Array.from({ length: 10 }, () => route('web', new Request('https://web.imp.test/'))),
  );

  const answer = await route('web', new Request('https://web.imp.test/'));

  expect(answer).toStrictEqual({
    kind: 'limited',
    detail: 'This site woke too often; try again later.',
    retryAfterS: 6,
  });
});

test('#createPublicRoute routes a running imp once the wake limit is hit', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ state: 'sleeping', stored });
  const limits = createPublicLimits(() => 0);
  const sleeping = createPublicRoute(() => Promise.resolve(imp), limits);
  const running = createPublicRoute(() => Promise.resolve({ ...imp, state: 'running' }), limits);

  await Promise.all(
    Array.from({ length: 11 }, () => sleeping('web', new Request('https://web.imp.test/'))),
  );

  const answer = await running('web', new Request('https://web.imp.test/'));

  expect(answer?.kind).toBe('imp');
});

test('#createPublicRoute wakes a sleeping imp again 6 seconds after the wake limit is hit', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ state: 'sleeping', stored });
  const clock = { durationMs: 0 };

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => clock.durationMs),
  );

  await Promise.all(
    Array.from({ length: 11 }, () => route('web', new Request('https://web.imp.test/'))),
  );

  clock.durationMs = 6000;

  const answer = await route('web', new Request('https://web.imp.test/'));

  expect(answer?.kind).toBe('imp');
});

test('#createPublicRoute limits the 65th open request to one imp', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  await Promise.all(
    Array.from({ length: 64 }, () => route('web', new Request('https://web.imp.test/'))),
  );

  const answer = await route('web', new Request('https://web.imp.test/'));

  expect(answer).toStrictEqual({
    kind: 'limited',
    detail: 'Too many open requests to this site.',
    retryAfterS: 1,
  });
});

test('#createPublicRoute frees one open slot for a release, however often it runs', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ stored });

  const route = createPublicRoute(
    () => Promise.resolve(imp),
    createPublicLimits(() => 0),
  );

  const held = await Promise.all(
    Array.from({ length: 64 }, () => route('web', new Request('https://web.imp.test/'))),
  );

  const [first] = held;

  if (first?.kind !== 'imp' || first.release === undefined) {
    throw new Error('the first request was not routed to the imp');
  }

  first.release();
  first.release();

  const answers = await Promise.all(
    Array.from({ length: 2 }, () => route('web', new Request('https://web.imp.test/'))),
  );

  expect(answers.map((answer) => answer?.kind)).toStrictEqual(['imp', 'limited']);
});

test('#createPublicRoute gives back the open slot of a wake it limits', async () => {
  const stored = buildMockStoredPublicAuth({ auth: 'none', user: null, hash: null });
  const imp = buildMockPublicImp({ state: 'sleeping', stored });
  const limits = createPublicLimits(() => 0);
  const sleeping = createPublicRoute(() => Promise.resolve(imp), limits);
  const running = createPublicRoute(() => Promise.resolve({ ...imp, state: 'running' }), limits);

  await Promise.all(
    Array.from({ length: 10 }, () => sleeping('web', new Request('https://web.imp.test/'))),
  );

  await Promise.all(
    Array.from({ length: 53 }, () => running('web', new Request('https://web.imp.test/'))),
  );

  await sleeping('web', new Request('https://web.imp.test/'));

  const answer = await running('web', new Request('https://web.imp.test/'));

  expect(answer?.kind).toBe('imp');
});

test('#createPublicRoute routes the host label of a public imp in a project to it, with that label as its realm, and the bare name to none', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'token',
    user: null,
    hash: buildCredentialHash('secret'),
  });

  const route = createPublicRoute(
    (label) => readPublicImp(ctx.db, label),
    createPublicLimits(createFakeClock().now),
  );

  const labelled = await route('pr-142--shop', new Request('https://pr-142--shop.imp.test/'));
  const bare = await route('pr-142', new Request('https://pr-142.imp.test/'));

  expect([labelled, bare]).toStrictEqual([
    { kind: 'unauthorized', challenge: 'Bearer realm="pr-142--shop", charset="UTF-8"' },
    null,
  ]);
});

test('#createPublicRoute routes an authorized request for the host label of a public imp in a project to that imp, by ID', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'token',
    user: null,
    hash: buildCredentialHash('secret'),
  });

  const route = createPublicRoute(
    (label) => readPublicImp(ctx.db, label),
    createPublicLimits(createFakeClock().now),
  );

  const answer = await route(
    'pr-142--shop',
    new Request('https://pr-142--shop.imp.test/', { headers: { authorization: 'Bearer secret' } }),
  );

  expect(answer).toStrictEqual({
    kind: 'imp',
    label: 'pr-142--shop',
    id: imp.id,
    service: null,
    isStill: expect.toBeFunction(),
    visitor: 'public',
    dropsAuthorization: true,
    keepsForwardedHost: false,
    release: expect.toBeFunction(),
  });
});
