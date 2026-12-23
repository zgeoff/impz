import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startStubFilesAgent } from '../../test-utils/vm/start-stub-files-agent';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return Object.assign(harness, { stack });
}

test('it writes a file through the agent and answers its guest path', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  const written = await ctx.client.files.write({
    name: 'dev',
    path: 'notes/today.json',
    content: '{"title":"kettle"}',
  });

  expect(written).toStrictEqual({ path: '/run/imp/files/notes/today.json' });
  expect([...agent.files]).toStrictEqual([['notes/today.json', '{"title":"kettle"}']]);
});

test('it removes a file through the agent and reports that it was there', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  agent.files.set('notes/today.json', '{}');

  const removed = await ctx.client.files.remove({ name: 'dev', path: 'notes/today.json' });

  expect(removed).toStrictEqual({ removed: true });
  expect(agent.files.size).toBe(0);
});

test('it reports a remove of a missing file as not removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  const removed = await ctx.client.files.remove({ name: 'dev', path: 'notes/today.json' });

  expect(removed).toStrictEqual({ removed: false });
});

test('it refuses a path outside the rule before it reaches the agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  await expect(
    ctx.client.files.write({ name: 'dev', path: '../etc/passwd', content: 'x' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(agent.requests).toStrictEqual([]);
});

test('it refuses a write to a full tree as BAD_REQUEST with the agent’s reason', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  agent.full.isFull = true;

  await expect(
    ctx.client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'the read-only files are full' });
});

test('it refuses a write on an agent from before the read-only files as AGENT_OUTDATED', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: false,
    stack: ctx.stack,
  });

  await expect(
    ctx.client.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });

  expect(agent.requests).toStrictEqual([]);
});

test('it lets an exec-scope token write a file', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await exec.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' });

  expect([...agent.files.keys()]).toStrictEqual(['notes/today.json']);
});

test('it refuses a read-scope token’s write as FORBIDDEN', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.19.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  const token = await ctx.client.tokens.create({ name: 'viewer', scope: 'read' });

  const read = ctx.buildClient(token.secret);

  await expect(
    read.files.write({ name: 'dev', path: 'notes/today.json', content: '{}' }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  expect(agent.requests).toStrictEqual([]);
});

test('it writes a file into an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.19.0';

  const seeded = await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  const agent = await startStubFilesAgent(buildTestVmPaths(ctx.dataDir, seeded.id).vsockSocket, {
    knowsFiles: true,
    stack: ctx.stack,
  });

  await ctx.client.files.write({ name: 'shop/pr-142', path: 'notes/today.json', content: '{}' });

  expect([...agent.files]).toStrictEqual([['notes/today.json', '{}']]);
});
