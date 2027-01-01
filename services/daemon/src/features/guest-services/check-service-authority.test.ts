import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { isRecord, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';

async function setupTest(imageUser: string) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');

  harness.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(harness.client, { name: 'dev' });

  const socket = harness.fake.findVsockPath(imp.id);

  invariant(socket !== null);

  const guest = await startTestGuest(socket, { imageUser, stack });
  const token = await harness.client.tokens.create({ name: 'fixture-exec', scope: 'exec' });

  return {
    manager: harness.client,
    sleep: () => harness.client.imps.sleep({ name: 'dev' }),
    exec: harness.buildClient(token.secret),
    guest,

    // the only service of the imp, as its owner sees it
    readService: async () => {
      const listed = await harness.client.services.list({ name: 'dev' });

      return listed.services[0];
    },
    readOutcome: async (mutation: Promise<object>) => {
      const result = await toSettledResult(mutation);

      if (result.status === 'fulfilled') {
        return 'OK';
      }

      const error: unknown = result.reason;

      invariant(isRecord(error) && typeof error['code'] === 'string');

      return error['code'];
    },
  };
}

test.each([
  {
    fixture: 'implicit named user',
    image: 'dev',
    user: undefined,
    existing: [],
    replace: false,
    expected: 'OK',
  },
  {
    fixture: 'explicit named image user',
    image: 'dev',
    user: 'dev',
    existing: [],
    replace: false,
    expected: 'OK',
  },
  {
    fixture: 'explicit numeric image user',
    image: '1050',
    user: '1050',
    existing: [],
    replace: false,
    expected: 'OK',
  },
  {
    fixture: 'implicit numeric image user',
    image: '1050',
    user: undefined,
    existing: [],
    replace: false,
    expected: 'OK',
  },
  {
    fixture: 'numeric replace with absent name',
    image: '1050',
    user: '1050',
    existing: [],
    replace: true,
    expected: 'OK',
  },
  {
    fixture: 'replace a non-root service',
    image: '1050',
    user: '1050',
    existing: ['1050'],
    replace: true,
    expected: 'OK',
  },
  {
    fixture: 'duplicate named service',
    image: 'dev',
    user: undefined,
    existing: ['dev'],
    replace: false,
    expected: 'CONFLICT',
  },
  {
    fixture: 'replace a root service',
    image: 'dev',
    user: 'dev',
    existing: ['root'],
    replace: true,
    expected: 'FORBIDDEN',
  },
  {
    fixture: 'name a different user',
    image: 'dev',
    user: 'other',
    existing: [],
    replace: false,
    expected: 'FORBIDDEN',
  },
  {
    fixture: 'publish a port',
    image: 'dev',
    user: 'dev',
    existing: [],
    replace: false,
    port: 3000,
    expected: 'FORBIDDEN',
  },
])('it checks resumed guest add authority for $fixture', async (example) => {
  const ctx = await setupTest(example.image);

  await Promise.all(
    example.existing.map((user) =>
      ctx.manager.services.add({ name: 'dev', service: { name: 'web', argv: ['first'], user } }),
    ),
  );

  await ctx.sleep();

  const prior = await ctx.readService();

  const seen = ctx.guest.requests.length;

  const outcome = await ctx.readOutcome(
    ctx.exec.services.add({
      name: 'dev',
      service: {
        name: 'web',
        argv: ['second'],
        ...(example.user === undefined ? {} : { user: example.user }),
      },
      replace: example.replace,
      ...('port' in example && { port: example.port }),
    }),
  );

  const ops = ctx.guest.requests
    .slice(seen)
    .map((request) => request.op)
    .filter((op) => op.startsWith('services.'));

  const service = await ctx.readService();

  expect({
    outcome,
    first: ops[0] ?? null,
    mutation: ops.includes('services.add-checked'),
    command: service?.argv,
  }).toStrictEqual({
    outcome: example.expected,
    first: 'port' in example ? null : 'services.list',
    mutation: example.expected !== 'FORBIDDEN',
    command: example.expected === 'OK' ? ['second'] : prior?.argv,
  });
});

test.each([
  {
    mutation: 'remove',
    fixture: 'unaddressed non-root service',
    existing: [{ user: 'dev' }],
    expected: 'OK',
  },
  {
    mutation: 'remove',
    fixture: 'addressed non-root service',
    existing: [{ user: 'dev', port: 3000 }],
    expected: 'OK',
  },
  {
    mutation: 'remove',
    fixture: 'root service',
    existing: [{ user: 'root' }],
    expected: 'FORBIDDEN',
  },
  {
    mutation: 'remove',
    fixture: 'missing service',
    existing: [],
    expected: 'FORBIDDEN',
  },
  {
    mutation: 'restart',
    fixture: 'non-root service',
    existing: [{ user: 'dev' }],
    expected: 'OK',
  },
  {
    mutation: 'restart',
    fixture: 'root service',
    existing: [{ user: 'root' }],
    expected: 'FORBIDDEN',
  },
  {
    mutation: 'restart',
    fixture: 'missing service',
    existing: [],
    expected: 'FORBIDDEN',
  },
] as const)('it checks resumed guest $mutation authority for a $fixture', async (example) => {
  const ctx = await setupTest('dev');

  await Promise.all(
    example.existing.map((entry) => {
      const { user, ...address } = entry;

      return ctx.manager.services.add({
        name: 'dev',
        service: { name: 'web', argv: ['first'], user },
        ...address,
      });
    }),
  );

  await ctx.sleep();

  const prior = await ctx.readService();

  const seen = ctx.guest.requests.length;

  const outcome = await ctx.readOutcome(
    ctx.exec.services[example.mutation]({ name: 'dev', service: 'web' }),
  );

  const ops = ctx.guest.requests
    .slice(seen)
    .map((request) => request.op)
    .filter((op) => op.startsWith('services.'));

  const service = await ctx.readService();

  expect({
    outcome,
    first: ops[0],
    mutation: ops.includes(`services.${example.mutation}-checked`),
    samePID: service?.pid === prior?.pid,
  }).toStrictEqual({
    outcome: example.expected,
    first: 'services.list',
    mutation: example.expected === 'OK',
    samePID: example.expected !== 'OK',
  });
});
