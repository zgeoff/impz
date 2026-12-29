import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import { toAuditedImp } from '../../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../../services/access/audit/with-audited-imp-open';
import { buildNamedAttributes } from '../../services/access/build-named-attributes';
import { isImpVisible } from '../../services/access/principal/is-imp-visible';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { tryImpdSocket } from '../../test-utils/surface/try-impd-socket';
import { createTunnelAccess } from './create-tunnel-access';

async function setupTest() {
  const gate = buildQueryGate('imps');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    rootToken: TEST_TOKEN,
    wrapDatabase: gate.wrap,
  });

  const port = new URL(harness.url).port;

  const tryTunnelSocket = (headers: Readonly<Record<string, string>>, name = 'nope') =>
    tryImpdSocket(port, '/tunnel', '', {
      headers,
      frame: { type: 'open', name, port: 5432 },
    });

  return Object.assign(harness, { gate, tryTunnelSocket });
}

test.each([
  ['prod', 'exec'],
  ['ghost', 'exec'],
  ['dev-a', 'read'],
] as const)(
  'it refuses a tunnel socket into %s on a %s token outside its grant',
  async (name, scope) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'prod' });
    await createReadyImp(ctx.client, { name: 'dev-a' });

    const made = await ctx.client.tokens.create({ name: 'agent', scope, imps: ['dev-*'] });
    const reply = await ctx.tryTunnelSocket({ authorization: `Bearer ${made.secret}` }, name);

    expect(JSON.parse(reply)).toMatchObject({
      type: 'error',
      code: 'FORBIDDEN',
      message: `token agent may not open a tunnel into imp ${name}`,
    });
  },
);

test('it refuses a tunnel to an exec token for dev-* on another imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'exec', imps: ['dev-*'] });
  const outcome = await ctx.tryTunnelSocket({ authorization: `Bearer ${made.secret}` }, 'prod');

  expect(JSON.parse(outcome)).toMatchObject({ type: 'error', code: 'FORBIDDEN' });
});

test('it lets a tunnel socket into an imp the token’s grant covers', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });

  const name = 'dev-a';

  const reply = await ctx.tryTunnelSocket({ authorization: `Bearer ${made.secret}` }, name);

  // the imp is not running, so the open reaches the backend and fails there
  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'AGENT_OUTDATED' });
});

test('it reads NOT_FOUND on a tunnel socket into a name that only an imp in a project holds', async () => {
  const ctx = await setupTest();

  await seedProjectImp({ db: ctx.impd.db }, { name: 'dev-a', project: 'team' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });
  const reply = await ctx.tryTunnelSocket({ authorization: `Bearer ${made.secret}` }, 'dev-a');

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

test('it refuses a tunnel into an imp in a project for a dev-* token, as it refuses an imp outside the grant', async () => {
  const authenticated = buildMockPrincipal({
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    display: 'agent',
  });

  const hidden = buildMockImpRecord({ name: 'dev-a', project: 'team' });

  const tunnels = createTunnelAccess({
    buildNamedAttributes,
    isImpVisible,
    toAuditedImp,
    withAuditedImpOpen,
    imps: {
      readImpRecord: () => Promise.resolve(hidden),
      readImp: () => Promise.reject(new Error('the lookup reached the imp')),
      openDial: () => Promise.reject(new Error('the dial reached the imp')),
      openListener: () => Promise.reject(new Error('the listener reached the imp')),
      openAccept: () => Promise.reject(new Error('the accept reached the imp')),
    },
    audit: { record: () => {} },
    now: () => 1_000_000,
  });

  const signal = new AbortController().signal;

  const access = tunnels({ principal: authenticated, ended: signal }, signal);

  await expect(access.readImpId('dev-a')).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'token agent may not open a tunnel into imp dev-a',
  });
});

test('it opens a tunnel socket into an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  const reply = await ctx.tryTunnelSocket({ authorization: `Bearer ${TEST_TOKEN}` }, 'shop/pr-142');

  // the test impd runs no guest, so an open that found the imp fails reaching it
  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'AGENT_OUTDATED' });
});

test('#tryTunnelSocket sends an open for the name and returns the first message', async () => {
  const ctx = await setupTest();
  const reply = await ctx.tryTunnelSocket({ authorization: `Bearer ${TEST_TOKEN}` }, 'db');

  expect(reply).toBe('{"type":"error","code":"NOT_FOUND","message":"imp db not found"}');
});

test('#tryTunnelSocket opens the tunnel on port 5432', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.tryTunnelSocket({ authorization: `Bearer ${TEST_TOKEN}` }, 'dev');

  await waitFor(async () => {
    const calls = await ctx.client.audit.calls({ name: 'dev' });

    expect(calls).toPartiallyContain({ procedure: 'tunnel:5432' });
  });
});

test('#tryTunnelSocket opens nope when no name is given', async () => {
  const ctx = await setupTest();
  const reply = await ctx.tryTunnelSocket({ authorization: `Bearer ${TEST_TOKEN}` });

  expect(reply).toBe('{"type":"error","code":"NOT_FOUND","message":"imp nope not found"}');
});

test('#tryTunnelSocket returns rejected when the upgrade is refused', async () => {
  const ctx = await setupTest();
  const reply = await ctx.tryTunnelSocket({});

  expect(reply).toBe('rejected');
});

test('#tryTunnelSocket returns closed when the server closes without a message', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev'] });

  ctx.gate.arm();

  const trying = ctx.tryTunnelSocket({ authorization: `Bearer ${made.secret}` }, 'dev');

  await ctx.gate.reached;

  await ctx.client.tokens.remove({ name: 'agent' });

  const reply = await trying;

  expect(reply).toBe('closed');
});
