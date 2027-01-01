import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { listImps } from '../../platform/db/list-imps';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { writeTokenRecord } from '../../services/access/storage/list-token-records';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { createImpInFreeSlot } from './create-imp-in-free-slot';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('it puts the imp in the lowest free slot', async () => {
  const ctx = await setupTest();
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

test('it refuses a caller whose token row is gone, and writes no imp', async () => {
  const ctx = await setupTest();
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

  await expect(creating).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('it reads the caller first in the transaction that writes the imp', async () => {
  const ctx = await setupTest();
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

test('it emits one ImpAdded, once it commits', async () => {
  const ctx = await setupTest();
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

test('it stamps the time of the database clock', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const image = await createImage(ctx.db, buildMockNewImage());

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

  expect(imp.createdAt).toStrictEqual(new Date(1_700_000_000_000));
});
