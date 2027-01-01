import { expect, test } from 'bun:test';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { updateImpSettings } from '../rows/update-imp-settings';

test('it writes an event no row describes, and the readers see it', async () => {
  const ctx = await createTestDatabase();

  await ctx.db.log.write(
    {
      ev: 'AgentExec',
      impId: 'imp-1',
      name: 'quiet-otter',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
    },
    1_800_000_000_000,
  );

  const read = await ctx.db.log.readAfter(0, 10);

  expect(read).toStrictEqual({
    kind: 'events',
    events: [
      {
        ev: 'AgentExec',
        impId: 'imp-1',
        name: 'quiet-otter',
        actor: 'token',
        actorName: 'ci',
        tty: false,
        command: 'ls',
        seq: 1,
        at: new Date(1_800_000_000_000),
      },
    ],
    throughSeq: 1,
    hasMore: false,
  });
});

test('it stores the imp an event names, never older than the change logged before it', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'web', project: 'shop' }));
  const head = await ctx.db.log.readHead();

  await Promise.all([
    ctx.db.log.write(
      {
        ev: 'AgentExec',
        impId: imp.id,
        name: 'web',
        actor: 'token',
        actorName: 'ci',
        tty: false,
        command: 'ls',
      },
      1_800_000_000_000,
    ),
    updateImpSettings(ctx.db, imp.id, {
      cpu: imp.cpu,
      vcpus: imp.vcpus,
      httpPort: imp.httpPort,
      project: 'lab',
    }),
  ]);

  const logged = await readLoggedEvents(ctx.db, head);

  const projects = logged.map((event) => ({ ev: event.ev, project: event.imp?.project }));

  expect(projects).toStrictEqual([
    { ev: 'AgentExec', project: 'shop' },
    { ev: 'ImpChanged', project: 'lab' },
  ]);
});

test('it logs a write that fails, and resolves', async () => {
  const db = createUnmigratedDatabase();
  const lines = captureImpdLogs();

  await db.log.write(
    {
      ev: 'AgentExec',
      impId: 'imp-1',
      name: 'quiet-otter',
      actor: 'token',
      actorName: 'ci',
      tty: false,
      command: 'ls',
    },
    1_800_000_000_000,
  );

  expect(lines).toSatisfyAny((line: string) => line.includes('failed to write a AgentExec event'));
});

test('it returns 0 for the head of a log with no events', async () => {
  const ctx = await createTestDatabase();
  const head = await ctx.db.log.readHead();

  expect(head).toBe(0);
});
