import { expect, mock, onTestFinished, test } from 'bun:test';
import { ORPCError } from '@impz/client';
import { buildStubImpdError } from '@impz/client/test-utils/build-stub-impd-error';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { RefusedError } from '../cli/refused-error';
import { createImpClient } from '../config/create-imp-client';
import { buildMockHostProbe } from '../test-utils/build-mock-host-probe';
import { buildRanking, createPlaced, readHostProbe } from './create-placed';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return { stack };
}

test('#buildRanking ranks the host with the most free RAM first, a tie in name order', () => {
  const ranking = buildRanking(
    [
      { host: 'a', value: buildMockHostProbe({ fit: { freeMemoryMib: 4096 } }) },
      { host: 'b', value: buildMockHostProbe({ fit: { freeMemoryMib: 15_360 } }) },
      { host: 'c', value: buildMockHostProbe({ fit: { freeMemoryMib: 8192 } }) },
      { host: 'd', value: buildMockHostProbe({ fit: { freeMemoryMib: 8192 } }) },
    ],
    { input: { name: 'dev' }, isPublic: false },
  );

  expect(ranking).toStrictEqual({
    ranked: [
      { host: 'b', freeMib: 15_360 },
      { host: 'c', freeMib: 8192 },
      { host: 'd', freeMib: 8192 },
      { host: 'a', freeMib: 4096 },
    ],
    dropped: [],
  });
});

test('#buildRanking drops a host that did not answer, with its error', () => {
  const ranking = buildRanking(
    [
      { host: 'laptop', error: 'no answer in 5 s' },
      { host: 'box', value: buildMockHostProbe({ fit: { freeMemoryMib: 4096 } }) },
    ],
    { input: { name: 'dev' }, isPublic: false },
  );

  expect(ranking).toStrictEqual({
    ranked: [{ host: 'box', freeMib: 4096 }],
    dropped: [{ host: 'laptop', reason: 'no answer in 5 s' }],
  });
});

test('#buildRanking drops a host that the imp does not fit, with each reason that impd gives', () => {
  const full = buildMockHostProbe({
    fit: {
      fits: false,
      reasons: [
        { code: 'RAM_BUDGET_EXCEEDED', message: 'not enough RAM' },
        { code: 'NOT_FOUND', message: 'image tools not found' },
      ],
    },
  });

  const ranking = buildRanking([{ host: 'full', value: full }], {
    input: { name: 'dev', image: 'tools' },
    isPublic: false,
  });

  expect(ranking).toStrictEqual({
    ranked: [],
    dropped: [{ host: 'full', reason: 'not enough RAM; image tools not found' }],
  });
});

test('#buildRanking drops a host whose token may not serve an imp to the internet', () => {
  const ranking = buildRanking(
    [{ host: 'limited', value: buildMockHostProbe({ mayExpose: false }) }],
    { input: { name: 'dev' }, isPublic: true },
  );

  expect(ranking).toStrictEqual({
    ranked: [],
    dropped: [
      {
        host: 'limited',
        reason: 'its token is limited to some imps, which --public needs it not to be',
      },
    ],
  });
});

test('#buildRanking rejects a name another host has already', () => {
  const answers = [
    { host: 'a', value: buildMockHostProbe() },
    { host: 'b', value: buildMockHostProbe({ imps: ['dev'] }) },
  ];

  expect(() =>
    buildRanking(answers, { input: { name: 'dev' }, isPublic: false }),
  ).toThrowWithMessage(RefusedError, 'dev exists on b already; pick another name');
});

test('#buildRanking refuses a name that a host holds in the project already', () => {
  const answers = [{ host: 'box', value: buildMockHostProbe({ imps: ['shop/web'] }) }];

  expect(() =>
    buildRanking(answers, { input: { name: 'web', project: 'shop' }, isPublic: false }),
  ).toThrowWithMessage(RefusedError, 'shop/web exists on box already; pick another name');
});

test('#buildRanking keeps a host that holds the bare name when the name in the project is free', () => {
  const box = buildMockHostProbe({ fit: { freeMemoryMib: 4096 }, imps: ['web'] });

  const ranking = buildRanking([{ host: 'box', value: box }], {
    input: { name: 'web', project: 'shop' },
    isPublic: false,
  });

  expect(ranking.ranked).toStrictEqual([{ host: 'box', freeMib: 4096 }]);
});

test('#buildRanking leaves a generated name to impd', () => {
  const box = buildMockHostProbe({ fit: { freeMemoryMib: 4096 }, imps: ['dev'] });
  const ranking = buildRanking([{ host: 'box', value: box }], { input: {}, isPublic: false });

  expect(ranking.ranked).toStrictEqual([{ host: 'box', freeMib: 4096 }]);
});

test('#readHostProbe reads the answer of impd and the names of its imps', async () => {
  const ctx = setupTest();

  const harness = await startTestImpd(ctx.stack, { env: { IMP_RAM_BUDGET_MIB: '8192' } });

  await harness.createTestImage('base');

  await createReadyImp(harness.client, { name: 'web', project: 'shop' });

  const client = createImpClient({ url: harness.url, token: TEST_TOKEN });

  const probe = await readHostProbe(client, new AbortController().signal, {
    input: { name: 'dev', image: 'missing' },
    isPublic: true,
  });

  expect(probe).toStrictEqual({
    fit: {
      fits: false,
      reasons: [
        {
          code: 'NOT_FOUND',
          message: 'image missing not found',
          data: { kind: 'image', name: 'missing' },
        },
      ],
      sleepsOthers: false,
      freeMemoryMib: expect.toBeWithin(1, 8192),
      freeDiskBytes: expect.any(Number),
    },
    imps: ['shop/web'],
    mayExpose: true,
  });
});

test.each([
  { isPublic: true, mayExpose: false },
  { isPublic: false, mayExpose: true },
])(
  '#readHostProbe answers $mayExpose for a limited token when the imp is public: $isPublic',
  async (row) => {
    const ctx = setupTest();

    const harness = await startTestImpd(ctx.stack);

    const made = await harness.client.tokens.create({
      name: 'agent',
      scope: 'manage',
      imps: ['dev*'],
    });

    const client = createImpClient({ url: harness.url, token: made.secret });

    const probe = await readHostProbe(client, new AbortController().signal, {
      input: { name: 'dev' },
      isPublic: row.isPublic,
    });

    expect(probe.mayExpose).toBe(row.mayExpose);
  },
);

test('#createPlaced moves on to the next host after a RAM refusal, with one create per host', async () => {
  const answers: Record<string, () => Promise<string>> = {
    alpha: () =>
      Promise.reject(
        buildStubImpdError('RAM_BUDGET_EXCEEDED', {
          message: 'Not enough RAM budget, even after sleeping idle imps',
        }),
      ),
    beta: () => Promise.resolve('imp on beta'),
    gamma: () => Promise.resolve('imp on gamma'),
  };

  const create = mock(
    (host: string) => answers[host]?.() ?? Promise.reject(new Error(`no answer for ${host}`)),
  );

  const placed = await createPlaced(
    [
      { host: 'alpha', freeMib: 3 },
      { host: 'beta', freeMib: 2 },
      { host: 'gamma', freeMib: 1 },
    ],
    create,
    () => {},
  );

  expect(placed).toStrictEqual({ host: 'beta', value: 'imp on beta' });
  expect(create.mock.calls).toStrictEqual([['alpha'], ['beta']]);
});

test('#createPlaced reports each RAM refusal with its host', async () => {
  const onRefusal = mock<(host: string, message: string) => void>();

  await createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    (host) =>
      host === 'a'
        ? Promise.reject(
            buildStubImpdError('RAM_BUDGET_EXCEEDED', {
              message: 'Not enough RAM budget, even after sleeping idle imps',
            }),
          )
        : Promise.resolve(`imp on ${host}`),
    onRefusal,
  );

  expect(onRefusal).toHaveBeenCalledExactlyOnceWith(
    'a',
    'Not enough RAM budget, even after sleeping idle imps',
  );
});

test('#createPlaced ends placement on a timeout, with no second create', async () => {
  const failure = new Error('no answer in 5 s');

  const create = mock<(host: string) => Promise<string>>(() => Promise.reject(failure));

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toBe(failure);

  expect(create.mock.calls).toStrictEqual([['a']]);
});

test('#createPlaced ends placement on a missing image, with no second create', async () => {
  const failure = new ORPCError('NOT_FOUND', { message: 'no image myapp' });

  const create = mock<(host: string) => Promise<string>>(() => Promise.reject(failure));

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toBe(failure);

  expect(create.mock.calls).toStrictEqual([['a']]);
});

test('#createPlaced ends placement on a refusal other than RAM, with no second create', async () => {
  const failure = new ORPCError('FORBIDDEN', { message: 'not allowed' });

  const create = mock<(host: string) => Promise<string>>(() => Promise.reject(failure));

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toBe(failure);

  expect(create.mock.calls).toStrictEqual([['a']]);
});

test('#createPlaced rejects when every host refuses for RAM', async () => {
  const create = mock<(host: string) => Promise<string>>(() =>
    Promise.reject(
      buildStubImpdError('RAM_BUDGET_EXCEEDED', {
        message: 'Not enough RAM budget, even after sleeping idle imps',
      }),
    ),
  );

  const placed = createPlaced(
    [
      { host: 'a', freeMib: 3 },
      { host: 'b', freeMib: 2 },
      { host: 'c', freeMib: 1 },
    ],
    create,
    () => {},
  );

  await expect(placed).rejects.toThrowWithMessage(
    RefusedError,
    'every host that could take the imp turned it away for RAM',
  );

  expect(create.mock.calls).toStrictEqual([['a'], ['b'], ['c']]);
});

test('#createPlaced rejects an empty ranking without a create', async () => {
  const create = mock<(host: string) => Promise<string>>(() => Promise.resolve('imp'));
  const placed = createPlaced([], create, () => {});

  await expect(placed).rejects.toThrowWithMessage(
    RefusedError,
    'every host that could take the imp turned it away for RAM',
  );

  expect(create).not.toHaveBeenCalled();
});
