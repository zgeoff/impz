import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { createImage } from '../../impd/images/create-image';
import type { ImpTransaction } from '../../platform/db/open-database';
import { readLiveCredential } from '../../services/access/auth/read-live-credential';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/services/build-mock-token-record';
import { writeTokenRecord } from '../../test-utils/services/write-token-record';
import { listImps } from '../rows/list-imps';
import { isRefused } from '../tables/refused';
import { createImpInFreeSlot } from './create-imp-in-free-slot';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  const makeTokenCheck = (tokenID: string) => async (trx: ImpTransaction) => {
    const caller = buildMockPrincipal({ credentialId: tokenID, revokedBy: [tokenID] });

    const live = await readLiveCredential(trx, caller, clock.now());

    return isRefused(live) ? live : null;
  };

  return { ...database, clock, makeTokenCheck };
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

  const check = ctx.makeTokenCheck('gone');

  const answer = await createImpInFreeSlot(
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
      check,
    },
  );

  const imps = await listImps(ctx.db);

  expect({ answer, imps }).toStrictEqual({
    answer: expect.objectContaining({ code: 'UNAUTHORIZED' }),
    imps: [],
  });
});

test('it reads the caller first in the transaction that writes the imp', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const check = ctx.makeTokenCheck(token.id);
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
      check,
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

  const answer = await createImpInFreeSlot(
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

  const imp = requireAnswer(answer);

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

  expect(requireAnswer(imp).createdAt).toStrictEqual(new Date(1_700_000_000_000));
});
