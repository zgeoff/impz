import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { seedProjectImp } from '@impz/daemon/test-utils/platform/seed-project-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildImpGuard } from '../imp-guard';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);
  const mcp = createMcpServer({ version: '1.2.3' });

  stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  return {
    createTestImage: harness.createTestImage,
    db: harness.db,
    impd: harness.impd,
    rootClient: createImpClient({
      url: 'http://impd.test',
      token: 'root-token',
      fetch: sendToImpd,
    }),
    sendToImpd,
    mcp,
    sent,
    reply: (message: string) => {
      sent.push(JSON.parse(message));
    },
  };
}

test('it lists the events after a cursor of the imps its guard allows', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'home-dev' });
  await ctx.rootClient.imps.create({ name: 'other' });

  const seen = await ctx.rootClient.events.list({});

  await ctx.rootClient.imps.sleep({ name: 'home-dev' });
  await ctx.rootClient.imps.sleep({ name: 'other' });

  const unguarded = await ctx.rootClient.events.list({ after: seen.after, logId: seen.logId });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_event_list', arguments: { after: seen.after, logId: seen.logId } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ prefix: 'home-' }),
      scope: 'read',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          events: [
            expect.objectContaining({
              ev: 'ImpChanged',
              reason: 'slept',
              imp: expect.objectContaining({ name: 'home-dev' }),
            }),
          ],
          after: unguarded.after,
          logId: seen.logId,
          hasMore: false,
        },
        isError: false,
      },
    },
  ]);
});

test('it lists the events of the imp an allowed project and name names, and of no namesake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const seedDeps = { db: ctx.db, impd: ctx.impd, createTestImage: ctx.createTestImage };

  const forge = await seedProjectImp(seedDeps, { name: 'dbx', project: 'forge', isRunning: true });

  await seedProjectImp(seedDeps, { name: 'dbx', project: 'other', isRunning: true });
  await seedProjectImp(seedDeps, { name: 'dbx', isRunning: true });

  const seen = await ctx.rootClient.events.list({});

  await ctx.rootClient.checkpoints.create({ name: 'forge/dbx', label: 'cp1' });
  await ctx.rootClient.checkpoints.create({ name: 'other/dbx', label: 'cp2' });
  await ctx.rootClient.checkpoints.create({ name: 'dbx', label: 'cp3' });
  await ctx.rootClient.imps.sleep({ name: 'forge/dbx' });
  await ctx.rootClient.imps.sleep({ name: 'other/dbx' });
  await ctx.rootClient.imps.sleep({ name: 'dbx' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_event_list', arguments: { after: seen.after, logId: seen.logId } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ allow: ['forge/dbx'] }),
      scope: 'read',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          events: [
            expect.objectContaining({ ev: 'CheckpointAdded', impId: forge.id }),
            expect.objectContaining({
              ev: 'ImpChanged',
              reason: 'slept',
              imp: expect.objectContaining({ id: forge.id, project: 'forge' }),
            }),
          ],
          after: expect.any(Number),
          logId: seen.logId,
          hasMore: false,
        },
        isError: false,
      },
    },
  ]);
});

test('it leaves out an event kind it does not know', async () => {
  const ctx = await setupTest();

  const page = Response.json({
    json: {
      events: [
        // oxlint-disable-next-line id-length -- `v` is the event format's version field
        { v: 1, at: '2026-10-02T12:00:00.000Z', seq: 4, logId: 'log-a', ev: 'KilnFired' },
        {
          // oxlint-disable-next-line id-length -- `v` is the event format's version field
          v: 1,
          at: '2026-10-02T12:00:00.000Z',
          seq: 5,
          logId: 'log-a',
          ev: 'GovernorDecision',
          decision: 'admitted',
          name: 'home-dev',
          trigger: 'wake',
          usedMib: 512,
          budgetMib: 4096,
        },
      ],
      after: 5,
      logId: 'log-a',
      hasMore: false,
    },
  });

  const answerPage = () => Promise.resolve(page);

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_event_list', arguments: { after: 3, logId: 'log-a' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: 'http://impd.test', token: 'root-token', fetch: answerPage }),
      guard: buildImpGuard({ prefix: 'home-' }),
      scope: 'read',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          events: [
            expect.objectContaining({
              ev: 'GovernorDecision',
              name: 'home-dev',
              seq: 5,
            }),
          ],
          after: 5,
          logId: 'log-a',
          hasMore: false,
        },
        isError: false,
      },
    },
  ]);
});

// an impd without the event list answers its path with a plain-text 404
test('it fails with the missing procedure on an impd that has no event list', async () => {
  const ctx = await setupTest();

  const notFound = new Response('NOT_FOUND', {
    status: 404,
    headers: { 'content-type': 'text/plain' },
  });

  const answerNotFound = () => Promise.resolve(notFound);

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_event_list', arguments: {} },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: answerNotFound,
      }),
      guard: buildImpGuard({ prefix: 'home-' }),
      scope: 'read',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'impd has no procedure events.list' }],
        isError: true,
      },
    },
  ]);
});
