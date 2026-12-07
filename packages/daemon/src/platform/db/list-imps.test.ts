import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildMockLeaseRecord } from '../../test-utils/imps/build-mock-lease-record';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { countImpsUsingImage, createImage } from './create-image';
import {
  JAIL_UIDS,
  countImpsByState,
  createImp,
  createImpInFreeSlot,
  listImps,
  readImpById,
  readImpByName,
  removeIdentityReset,
  removeImp,
  removeTrustPending,
  updateImpActivity,
  updateImpAddress,
  updateImpCommitted,
  updateImpDisk,
  updateImpMove,
  updateImpRequest,
  updateImpSettings,
} from './list-imps';
import { writeMovedLeases } from './list-leases';
import { writeTokenRecord } from './list-token-records';
import { requireLiveCredential } from './require-live-credential';
import { SlotTakenError } from './slot-taken-error';
import { updateImpState } from './update-imp-state';

test('#createImp returns a creating imp with the defaults for what it leaves out', async () => {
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
    hasOopsHold: false,
    oopsBootId: null,
    vmId: null,
    firecrackerVersion: null,
    httpPort: 8080,
    diskBytes: 32 * 1024 ** 3,
    isDiskGrowPending: false,
    publicAuth: null,
    cpu: { limit: null, weight: 100 },
    wakeCount: 0,
    jailUid: JAIL_UIDS.first,
    awakeMs: 0,
    awakeSince: null,
    isIdentityResetPending: false,
    isBackedUp: true,
    isTrustPending: false,
    moveState: null,
    owner: null,
    project: null,
    labels: {},
  });
});

test('#createImp keeps an imp created with backup off out of backups', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, isBackedUp: false }),
  );

  expect(imp.isBackedUp).toBe(false);
});

test('#createImp keeps the memory a guest may grow to', async () => {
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

test('#createImp emits one ImpAdded', async () => {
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

test('#createImp rejects a duplicate name with a clash naming the column', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  expect(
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

test('#createImp keeps one name in two projects', async () => {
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

test('#createImp rejects a second imp of one name with no project as a clash on name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { name: 'api', imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, slot: 0 }));

  expect(
    createImp(ctx.db, buildMockNewImp({ ...base, slot: 1, ip: '10.66.0.3' })),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: 'name' });
});

test('#createImp rejects a second imp of one name in one project as a clash on name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { name: 'api', project: 'shop', imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, slot: 0 }));

  expect(
    createImp(ctx.db, buildMockNewImp({ ...base, slot: 1, ip: '10.66.0.3' })),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: 'name' });
});

test('#createImp stores and reads back the owner, project and labels', async () => {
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

test('#createImp gives two creates at once a jail uid each', async () => {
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

test('#createImp rejects a duplicate slot with a clash naming the column', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0, ip: '10.66.0.2' }),
  );

  expect(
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

test('#createImp gives each imp the lowest free jail uid', async () => {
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

test('#createImp gives a destroyed imp’s jail uid to the next imp', async () => {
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

test('#createImp throws when every jail uid is taken', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${JAIL_UIDS.count})
    INSERT INTO imps (id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at,
      last_active_at, jail_uid)
    SELECT 'imp-' || i, 'imp-' || i, ${image.id}, 'stopped', 1, 512, i, 'ip-' || i, 0, 0,
      ${JAIL_UIDS.first} + i
    FROM n`.execute(ctx.db);

  expect(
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

test('#countImpsByState counts the imps in each state that has one', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const running = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 2, ip: '10.66.0.4' }),
  );

  await updateImpState(ctx.db, running.id, { reason: 'booted', state: 'running' });

  const counts = await countImpsByState(ctx.db);

  expect(counts).toStrictEqual(
    new Map([
      ['creating', 2],
      ['running', 1],
    ]),
  );
});

test('#countImpsUsingImage counts the imps of one image', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());
  const other = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: other.name, imageArtifactId: other.id, slot: 2, ip: '10.66.0.4' }),
  );

  const count = await countImpsUsingImage(ctx.db, image.name);

  expect(count).toBe(2);
});

test('#createImpInFreeSlot puts the imp in the lowest free slot', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  const imp = await createImpInFreeSlot(
    ctx.db,
    {
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      vcpus: 2,
      memoryMib: 2048,
    },
    { count: 16, findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}` },
  );

  expect(imp).toMatchObject({ slot: 1, ip: '10.66.0.6' });
});

test('#createImpInFreeSlot refuses a caller whose token row is gone, and writes no imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const creating = createImpInFreeSlot(
    ctx.db,
    {
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      vcpus: 2,
      memoryMib: 2048,
    },
    {
      count: 16,
      findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}`,
      check: (queries) => requireLiveCredential(queries, caller, Date.now()),
    },
  );

  expect(creating).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([creating]);

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('#createImpInFreeSlot reads the caller first in the transaction that writes the imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await createImpInFreeSlot(
    ctx.db,
    {
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      vcpus: 2,
      memoryMib: 2048,
    },
    {
      count: 16,
      findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}`,
      check: (queries) => requireLiveCredential(queries, caller, Date.now()),
    },
  );

  expect(log.readWriteTransaction('imps').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#createImpInFreeSlot emits one ImpAdded, once it commits', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());
  const head = await ctx.db.log.readHead();

  const imp = await createImpInFreeSlot(
    ctx.db,
    {
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      vcpus: 2,
      memoryMib: 2048,
    },
    { count: 16, findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}` },
  );

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([{ ev: 'ImpAdded', imp, seq: head + 1, at: expect.any(Date) }]);
});

test('#createImpInFreeSlot leaves a slot a live ticket keeps to a new imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await ctx.db
    .insertInto('move_tickets')
    .values(buildMockMoveTicketRow({ slot: 0, stream_by: 1_800_000_060_000 }))
    .execute();

  const imp = await createImpInFreeSlot(
    ctx.db,
    {
      name: 'new',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      vcpus: 2,
      memoryMib: 2048,
    },
    {
      count: 4,
      findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}`,
      now: () => 1_800_000_000_000,
    },
  );

  expect(imp.slot).toBe(1);
});

test('#createImpInFreeSlot gives a warm move the slot its own ticket keeps', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await ctx.db
    .insertInto('move_tickets')
    .values(buildMockMoveTicketRow({ name: 'moved', slot: 0, stream_by: Date.now() + 60_000 }))
    .execute();

  const imp = await createImpInFreeSlot(
    ctx.db,
    {
      name: 'moved',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      vcpus: 2,
      memoryMib: 2048,
    },
    { count: 4, findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}`, slot: 0 },
  );

  expect(imp.slot).toBe(0);
});

test('#createImpInFreeSlot refuses a warm move a slot an imp holds', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  expect(
    createImpInFreeSlot(
      ctx.db,
      {
        name: 'moved',
        imageName: image.name,
        imageArtifactId: image.id,
        imageDigest: image.digest,
        vcpus: 2,
        memoryMib: 2048,
      },
      { count: 4, findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}`, slot: 1 },
    ),
  ).rejects.toThrowWithMessage(SlotTakenError, 'slot 1 is taken on this host');
});

test('#createImpInFreeSlot refuses a warm move a slot past this host’s slots', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  expect(
    createImpInFreeSlot(
      ctx.db,
      {
        name: 'moved',
        imageName: image.name,
        imageArtifactId: image.id,
        imageDigest: image.digest,
        vcpus: 2,
        memoryMib: 2048,
      },
      { count: 4, findIp: (slot) => `10.66.0.${String(slot * 4 + 2)}`, slot: 4 },
    ),
  ).rejects.toThrowWithMessage(SlotTakenError, 'slot 4 is taken on this host');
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

test('#updateImpActivity records when the imp was last active', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpActivity(ctx.db, imp.id, new Date('2026-10-02T01:00:00Z'));

  const active = await readImpById(ctx.db, imp.id);

  expect(active?.lastActiveAt).toStrictEqual(new Date('2026-10-02T01:00:00Z'));
});

test('#updateImpDisk emits ImpChanged resized for a new disk size', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, diskBytes: 1024 }),
  );

  const head = await ctx.db.log.readHead();
  const sized = await updateImpDisk(ctx.db, imp.id, { diskBytes: 2048, isGrowPending: true });
  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    { ev: 'ImpChanged', imp: sized, reason: 'resized', seq: head + 1, at: expect.any(Date) },
  ]);
});

test('#updateImpDisk emits nothing for a pending grow alone', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, diskBytes: 1024 }),
  );

  const head = await ctx.db.log.readHead();

  await updateImpDisk(ctx.db, imp.id, { diskBytes: 1024, isGrowPending: true });

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([]);
});

test('#updateImpDisk records a grow the guest still owes', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, diskBytes: 1024 }),
  );

  const sized = await updateImpDisk(ctx.db, imp.id, { diskBytes: 2048, isGrowPending: true });

  expect(sized).toMatchObject({ diskBytes: 2048, isDiskGrowPending: true });
});

test('#updateImpSettings changes the CPU, the vcpus and the port', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, vcpus: 1 }),
  );

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: 1.5, weight: 200 },
    vcpus: 4,
    httpPort: 3000,
  });

  expect(updated).toMatchObject({ cpu: { limit: 1.5, weight: 200 }, vcpus: 4, httpPort: 3000 });
});

test('#updateImpSettings moves an imp to a project and replaces its labels', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      imageName: image.name,
      imageArtifactId: image.id,
      labels: { tier: 'web' },
    }),
  );

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
    labels: { env: 'dev' },
  });

  expect({ project: updated.project, labels: updated.labels }).toStrictEqual({
    project: 'shop',
    labels: { env: 'dev' },
  });
});

test('#updateImpSettings leaves the project and labels alone when it is given neither', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      project: 'shop',
      labels: { tier: 'web' },
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: 3000,
  });

  expect({ project: updated.project, labels: updated.labels }).toStrictEqual({
    project: 'shop',
    labels: { tier: 'web' },
  });
});

test('#updateImpSettings clears the project with null', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      project: 'shop',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: null,
  });

  expect(updated.project).toBeNull();
});

test.each([
  {
    title: 'a name taken in the new project',
    held: { name: 'pr-142', project: 'shop' },
    column: 'name',
  },
  {
    title: 'a host label another imp holds',
    held: { name: 'pr-142--shop', project: null },
    column: 'label',
  },
])('#updateImpSettings refuses $title and changes nothing', async (row) => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, ...row.held, slot: 0 }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ ...base, name: 'pr-142', slot: 1, ip: '10.66.0.3', labels: { tier: 'web' } }),
  );

  const head = await ctx.db.log.readHead();

  expect(
    updateImpSettings(ctx.db, imp.id, {
      cpu: { limit: null, weight: 100 },
      vcpus: imp.vcpus,
      httpPort: imp.httpPort,
      project: 'shop',
      labels: { env: 'dev' },
    }),
  ).rejects.toMatchObject({ name: 'ImpClashError', column: row.column });

  const after = await readImpById(ctx.db, imp.id);
  const headAfter = await ctx.db.log.readHead();

  expect({ project: after?.project, labels: after?.labels }).toStrictEqual({
    project: null,
    labels: { tier: 'web' },
  });

  expect(headAfter).toBe(head);
});

test('#updateImpSettings emits ImpChanged updated', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: 2,
    httpPort: 8080,
  });

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    { ev: 'ImpChanged', imp: updated, reason: 'updated', seq: head + 1, at: expect.any(Date) },
  ]);
});

test('#updateImpSettings logs the host label an imp held before a change of project', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'pr-142', imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
  });

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    {
      ev: 'ImpChanged',
      imp: updated,
      reason: 'updated',
      fromHostLabel: 'pr-142',
      seq: head + 1,
      at: expect.any(Date),
    },
  ]);
});

test('#updateImpSettings logs no former host label for a change of project to the one the imp is in', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'pr-142',
      project: 'shop',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const head = await ctx.db.log.readHead();

  const updated = await updateImpSettings(ctx.db, imp.id, {
    cpu: { limit: null, weight: 100 },
    vcpus: imp.vcpus,
    httpPort: imp.httpPort,
    project: 'shop',
    labels: { env: 'dev' },
  });

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    { ev: 'ImpChanged', imp: updated, reason: 'updated', seq: head + 1, at: expect.any(Date) },
  ]);
});

test('#updateImpCommitted takes the move mark off and commits the imp’s tickets', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  await ctx.db
    .insertInto('move_tickets')
    .values(buildMockMoveTicketRow({ id: 'ticket', imp_id: imp.id }))
    .execute();

  const committed = await updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000);

  const ticket = await ctx.db
    .selectFrom('move_tickets')
    .select('committed_at')
    .where('id', '=', 'ticket')
    .executeTakeFirstOrThrow();

  expect(committed.moveState).toBeNull();
  expect(ticket.committed_at).toBe(1_800_000_000_000);
});

test('#updateImpCommitted logs the commit, then a held change for the leases the move brought', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  await writeMovedLeases(ctx.db, imp.id, [buildMockLeaseRecord({ until: null })]);

  const head = await ctx.db.log.readHead();
  const committed = await updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000);
  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    { ev: 'ImpChanged', imp: committed, reason: 'updated', seq: head + 1, at: expect.any(Date) },
    { ev: 'ImpChanged', imp: committed, reason: 'held', seq: head + 2, at: expect.any(Date) },
  ]);
});

test('#updateImpCommitted logs only the commit for an imp with no lease', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  const head = await ctx.db.log.readHead();
  const committed = await updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000);
  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    { ev: 'ImpChanged', imp: committed, reason: 'updated', seq: head + 1, at: expect.any(Date) },
  ]);
});

test('#updateImpCommitted leaves a warm move’s imp asleep on its memory, trust pending', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'stopped', state: 'stopped' });

  const committed = await updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000, true);

  expect(committed).toMatchObject({
    state: 'sleeping',
    sleptAt: new Date(1_800_000_000_000),
    isTrustPending: true,
    moveState: null,
  });
});

test('#updateImpCommitted refuses a warm commit the lifecycle table does not list', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'failed', state: 'error' });

  expect(updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000, true)).rejects.toMatchObject({
    code: 'INVALID_STATE',
  });
});

test('#updateImpCommitted leaves the move mark on a warm commit it refuses', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'failed', state: 'error' });
  await updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000, true).catch(() => {});

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.moveState).toBe('receiving');
});

test('#updateImpCommitted leaves a cold move’s imp in its state', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'receiving' }),
  );

  const committed = await updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000);

  expect(committed).toMatchObject({ state: 'creating', isTrustPending: false });
});

test('#removeTrustPending clears a pending trust install', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'stopped', state: 'stopped' });
  await updateImpCommitted(ctx.db, imp.id, 1_800_000_000_000, true);

  const removed = await removeTrustPending(ctx.db, imp.id);

  expect(removed.isTrustPending).toBeFalse();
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

test('#removeImp reports a removed imp as removed', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const isRemoved = await removeImp(ctx.db, imp.id);

  expect(isRemoved).toBeTrue();
});

test('#removeImp emits one ImpRemoved', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();

  await removeImp(ctx.db, imp.id);

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([{ ev: 'ImpRemoved', imp, seq: head + 1, at: expect.any(Date) }]);
});

test('#removeImp reports an imp that is gone already as not removed', async () => {
  const ctx = await createTestDatabase();
  const isRemoved = await removeImp(ctx.db, 'missing');

  expect(isRemoved).toBeFalse();
});

test.each([
  ['an unmarked imp to sending', {}, 'sending'],
  ['a sending imp back to unmarked', { moveState: 'sending' }, null],
  ['a sending imp to moved', { moveState: 'sending' }, 'moved'],
  ['a moved imp back to unmarked', { moveState: 'moved' }, null],
  ['an unmarked imp to receiving', {}, 'receiving'],
  ['a receiving imp to unmarked', { moveState: 'receiving' }, null],
  ['an unmarked imp, left unmarked', {}, null],
  ['a sending imp, left sending', { moveState: 'sending' }, 'sending'],
] as const)('#updateImpMove takes %s', async (_kind, start, to) => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, ...start }),
  );

  const updated = await updateImpMove(ctx.db, imp.id, to);

  expect(updated.moveState).toBe(to);
});

test.each([
  ['an unmarked imp straight to moved', {}, 'moved', 'null to moved'],
  ['a moved imp back to sending', { moveState: 'moved' }, 'sending', 'moved to sending'],
  ['a moved imp to receiving', { moveState: 'moved' }, 'receiving', 'moved to receiving'],
  ['a sending imp to receiving', { moveState: 'sending' }, 'receiving', 'sending to receiving'],
  ['a receiving imp to moved', { moveState: 'receiving' }, 'moved', 'receiving to moved'],
] as const)('#updateImpMove refuses %s and keeps the mark', async (_kind, start, to, change) => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, ...start }),
  );

  expect(updateImpMove(ctx.db, imp.id, to)).rejects.toThrow(
    `imp ${imp.id}: the move mark cannot go from ${change}`,
  );

  const kept = await readImpById(ctx.db, imp.id);

  expect(kept?.moveState).toBe(imp.moveState);
});

test.each([
  { first: { name: 'pr--shop', project: null }, second: { name: 'pr', project: 'shop' } },
  { first: { name: 'pr', project: 'shop' }, second: { name: 'pr--shop', project: null } },
])(
  '#createImp rejects $second.name in project $second.project as a clash on its host label with $first.name',
  async (row) => {
    const ctx = await createTestDatabase();
    const image = await createImage(ctx.db, buildMockNewImage());

    const base = { imageName: image.name, imageArtifactId: image.id };

    await createImp(ctx.db, buildMockNewImp({ ...base, ...row.first, slot: 0 }));

    expect(
      createImp(ctx.db, buildMockNewImp({ ...base, ...row.second, slot: 1, ip: '10.66.0.3' })),
    ).rejects.toMatchObject({
      name: 'ImpClashError',
      column: 'label',
      holder: { name: row.first.name, project: row.first.project },
    });
  },
);

test('#createImp writes no row for an imp whose host label is taken', async () => {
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
