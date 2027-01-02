import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { createImage } from '../../impd/images/create-image';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { readNextBootCause } from '../../test-utils/platform/read-next-boot-cause';
import { removeImp } from '../../test-utils/platform/remove-imp';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { seedRunningImp } from '../../test-utils/platform/seed-running-imp';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { listColdBoots } from '../state/list-cold-boots';
import { commitImpFact } from '../state/write-imp-fact';
import { JAIL_UIDS } from './constants';
import {
  listImps,
  readImpById,
  readImpByName,
  removeIdentityReset,
  updateImpActivity,
  updateImpAddress,
  updateImpRequest,
} from './list-imps';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('#writeImpRow returns a creating imp with the defaults for what it leaves out', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      vcpus: 2,
      memoryMib: 2048,
      slot: 0,
      ip: '10.66.0.2',
    }),
  );

  expect(imp).toStrictEqual({
    id: expect.toBeString(),
    name: 'dev',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    state: 'creating',
    kind: 'user',
    vcpus: 2,
    memoryMib: 2048,
    maxMemoryMib: 2048,
    slot: 0,
    ip: '10.66.0.2',
    createdAt: expect.toBeValidDate(),
    lastActiveAt: expect.toBeValidDate(),
    lastRequestAt: null,
    sleptAt: null,
    holdUntil: null,
    error: null,
    diskChangedAtMs: imp.createdAt.getTime(),
    hasOopsHold: false,
    oopsBootId: null,
    vmId: null,
    firecrackerVersion: null,
    httpPort: 8080,
    diskBytes: 32 * 1024 ** 3,
    isDiskGrowPending: false,
    cpu: { limit: null, weight: 100 },
    wakeCount: 0,
    jailUid: JAIL_UIDS.first,
    awakeMs: 0,
    awakeSince: null,
    isIdentityResetPending: false,
    isBackedUp: true,
    owner: null,
    project: null,
    labels: {},
    servicePorts: {},
  });
});

test('#writeImpRow keeps an imp created with backup off out of backups', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, isBackedUp: false }),
  );

  expect(imp.isBackedUp).toBe(false);
});

test('#writeImpRow keeps the memory a guest may grow to', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      imageName: image.name,
      imageArtifactId: image.id,
      memoryMib: 1024,
      maxMemoryMib: 4096,
    }),
  );

  expect(imp.maxMemoryMib).toBe(4096);
});

test('#writeImpRow emits one ImpAdded', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());
  const head = await ctx.db.log.readHead();

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([{ ev: 'ImpAdded', imp, seq: head + 1, at: expect.any(Date) }]);
});

test('#writeImpRow rejects a duplicate name with a clash naming the column', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await expect(
    createImp(
      ctx.db,
      buildMockNewImp({
        name: 'dev',
        imageName: image.name,
        imageArtifactId: image.id,
        slot: 1,
        ip: '10.66.0.3',
      }),
    ),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: 'name' });
});

test('#writeImpRow keeps one name in two projects', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { name: 'api', imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, project: 'shop', slot: 0 }));

  const second = await createImp(
    ctx.db,
    buildMockNewImp({ ...base, project: 'blog', slot: 1, ip: '10.66.0.3' }),
  );

  expect(second.project).toBe('blog');
});

test('#writeImpRow rejects a second imp of one name with no project as a clash on name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { name: 'api', imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, slot: 0 }));

  await expect(
    createImp(ctx.db, buildMockNewImp({ ...base, slot: 1, ip: '10.66.0.3' })),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: 'name' });
});

test('#writeImpRow rejects a second imp of one name in one project as a clash on name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { name: 'api', project: 'shop', imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, slot: 0 }));

  await expect(
    createImp(ctx.db, buildMockNewImp({ ...base, slot: 1, ip: '10.66.0.3' })),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: 'name' });
});

test('#writeImpRow stores and reads back the owner, project and labels', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const owner = { iss: 'host:h1', sub: 'token:tok-1' };

  const created = await createImp(
    ctx.db,
    buildMockNewImp({
      imageName: image.name,
      imageArtifactId: image.id,
      owner,
      project: 'shop',
      labels: { tier: 'web' },
    }),
  );

  const imp = await readImpById(ctx.db, created.id);

  expect(imp).toMatchObject({
    owner,
    project: 'shop',
    labels: { tier: 'web' },
  });
});

test('#writeImpRow gives two creates at once a jail uid each', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const created = await Promise.all([
    createImp(
      ctx.db,
      buildMockNewImp({
        imageName: image.name,
        imageArtifactId: image.id,
        slot: 0,
        ip: '10.66.0.2',
      }),
    ),
    createImp(
      ctx.db,
      buildMockNewImp({
        imageName: image.name,
        imageArtifactId: image.id,
        slot: 1,
        ip: '10.66.0.3',
      }),
    ),
  ]);

  expect(created.map((imp) => imp.jailUid)).toStrictEqual([JAIL_UIDS.first, JAIL_UIDS.first + 1]);
});

test('#writeImpRow rejects a duplicate slot with a clash naming the column', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0, ip: '10.66.0.2' }),
  );

  await expect(
    createImp(
      ctx.db,
      buildMockNewImp({
        imageName: image.name,
        imageArtifactId: image.id,
        slot: 0,
        ip: '10.66.9.9',
      }),
    ),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: 'slot' });
});

test('#writeImpRow gives each imp the lowest free jail uid', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  const second = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  expect(second.jailUid).toBe(JAIL_UIDS.first + 1);
});

test('#writeImpRow gives a destroyed imp’s jail uid to the next imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const first = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  await removeImp(ctx.db, first.id);

  const third = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 2, ip: '10.66.0.4' }),
  );

  const stored = await readImpById(ctx.db, third.id);

  expect(stored?.jailUid).toBe(JAIL_UIDS.first);
});

test('#writeImpRow throws when every jail uid is taken', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await runSql(
    ctx.db,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
    INSERT INTO imps (id, name, state, vcpus, memory_mib, slot, ip, created_at,
      last_active_at, jail_uid)
    SELECT 'imp-' || i, 'imp-' || i, 'stopped', 1, 512, i, 'ip-' || i, 0, 0, ? + i
    FROM n`,
    [JAIL_UIDS.count, JAIL_UIDS.first],
  );

  await expect(
    createImp(
      ctx.db,
      buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: JAIL_UIDS.count }),
    ),
  ).rejects.toThrowWithMessage(Error, 'every one of the 65536 jail uids is taken');
});

test('#readImpByName finds the imp of that name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  const found = await readImpByName(ctx.db, 'dev');

  expect(found).toStrictEqual(imp);
});

test('#readImpByName finds the imp with no project beside a project imp of that name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { name: 'app', imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, project: 'shop', slot: 0 }));

  const bare = await createImp(ctx.db, buildMockNewImp({ ...base, slot: 1, ip: '10.66.0.3' }));
  const found = await readImpByName(ctx.db, 'app');

  expect(found?.id).toBe(bare.id);
});

test('#readImpByName finds nothing for a name only a project imp has', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'app',
      project: 'shop',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const found = await readImpByName(ctx.db, 'app');

  expect(found).toBeUndefined();
});

test('#readImpByName finds nothing for a name no imp has', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  const found = await readImpByName(ctx.db, 'nope');

  expect(found).toBeUndefined();
});

test('#readImpById finds the imp of that id', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const found = await readImpById(ctx.db, imp.id);

  expect(found).toStrictEqual(imp);
});

test('#listImps lists every imp by name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'b', imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'a',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 1,
      ip: '10.66.0.3',
    }),
  );

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => imp.name)).toStrictEqual(['a', 'b']);
});

test('#updateImpAddress records the address the imp answers on', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, ip: '10.66.0.2' }),
  );

  const head = await ctx.db.log.readHead();
  const moved = await updateImpAddress(ctx.db, imp.id, '127.0.0.1');
  const logged = await readLoggedEvents(ctx.db, head);
  const read = await readImpById(ctx.db, imp.id);

  expect(read).toMatchObject({ ip: '127.0.0.1' });

  expect(logged).toStrictEqual([
    { ev: 'ImpChanged', imp: moved, reason: 'updated', seq: head + 1, at: expect.any(Date) },
  ]);
});

test('#updateImpRequest keeps both times when an older request time lands after a newer one', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpRequest(ctx.db, imp.id, new Date('2030-10-02T01:05:00Z'));
  await updateImpRequest(ctx.db, imp.id, new Date('2030-10-02T01:00:00Z'));

  const requested = await readImpById(ctx.db, imp.id);

  expect({
    lastActiveAt: requested?.lastActiveAt,
    lastRequestAt: requested?.lastRequestAt,
  }).toStrictEqual({
    lastActiveAt: new Date('2030-10-02T01:05:00Z'),
    lastRequestAt: new Date('2030-10-02T01:05:00Z'),
  });
});

test('#updateImpActivity ignores a stale sample that lands after more recent activity', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const latest = new Date(imp.lastActiveAt.getTime() + 10_000);

  await updateImpActivity(ctx.db, imp.id, latest);
  await updateImpActivity(ctx.db, imp.id, imp.lastActiveAt);

  const active = await readImpById(ctx.db, imp.id);

  expect(active?.lastActiveAt).toStrictEqual(latest);
});

test('#removeIdentityReset clears a pending identity reset', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      imageName: image.name,
      imageArtifactId: image.id,
      isIdentityResetPending: true,
    }),
  );

  const reset = await removeIdentityReset(ctx.db, imp.id);

  expect(reset.isIdentityResetPending).toBeFalse();
});

test.each([
  { first: { name: 'pr--shop', project: null }, second: { name: 'pr', project: 'shop' } },
  { first: { name: 'pr', project: 'shop' }, second: { name: 'pr--shop', project: null } },
])(
  '#writeImpRow rejects $second.name in project $second.project as a clash on its host label with $first.name',
  async (row) => {
    const ctx = await createTestDatabase();
    const image = await createImage(ctx.db, buildMockNewImage());

    const base = { imageName: image.name, imageArtifactId: image.id };

    await createImp(ctx.db, buildMockNewImp({ ...base, ...row.first, slot: 0 }));

    await expect(
      createImp(ctx.db, buildMockNewImp({ ...base, ...row.second, slot: 1, ip: '10.66.0.3' })),
    ).rejects.toMatchObject({
      name: 'ImpClashError',
      column: 'label',
      holder: { name: row.first.name, project: row.first.project },
    });
  },
);

test('#writeImpRow writes no row for an imp whose host label is taken', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, name: 'pr--shop', slot: 0 }));

  await createImp(
    ctx.db,
    buildMockNewImp({ ...base, name: 'pr', project: 'shop', slot: 1, ip: '10.66.0.3' }),
  ).catch(() => null);

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => imp.name)).toStrictEqual(['pr--shop']);
});

test('#commitImpFact leaves the imp as it was when its event fails to write', async () => {
  const ctx = await setupTest();
  const running = await seedRunningImp(ctx);

  await seedImpFact(ctx.db, running.id, { kind: 'stopped' });

  const imp = await seedImpFact(ctx.db, running.id, {
    kind: 'disk-swapped',
    checkpointId: 'garden',
    diskBytes: running.diskBytes,
    durationMs: 2,
    steps: {},
    needsNewIdentity: false,
  });

  await runSql(
    ctx.db,
    `CREATE TRIGGER fail_point BEFORE INSERT ON events
    BEGIN SELECT RAISE(ABORT, 'fail point'); END`,
  );

  const update = commitImpFact(ctx.db, imp, {
    kind: 'running',
    how: 'booted',
    vmID: 'v_first',
    bootID: 'cut-boot',
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  await expect(update).rejects.toThrow('fail point');

  const after = await readImpById(ctx.db, imp.id);
  const boots = await listColdBoots(ctx.db, imp.id);
  const pending = await readNextBootCause(ctx.db, imp.id);

  expect({ after, boots, pending }).toStrictEqual({ after: imp, boots: [], pending: 'restore' });
});

test('#commitImpFact rolls back the kernel hold and VM end when its event fails', async () => {
  const ctx = await setupTest();
  const running = await seedRunningImp(ctx);
  const head = await ctx.db.log.readHead();

  await runSql(
    ctx.db,
    "CREATE TRIGGER fail_lost BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'lost event'); END",
  );

  const change = commitImpFact(ctx.db, running, {
    kind: 'stopped',
    how: 'vm-gone',
    fault: { bootID: 'fault-1', owners: null, seenAt: 50 },
    oom: false,
    awakeUntil: new Date(50),
  });

  await expect(change).rejects.toThrow('lost event');

  const after = await readImpById(ctx.db, running.id);
  const pending = await readNextBootCause(ctx.db, running.id);
  const events = await ctx.db.log.readHead();

  expect({ after, pending, events }).toStrictEqual({
    after: running,
    pending: null,
    events: head,
  });
});
