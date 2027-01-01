import { expect, onTestFinished, test } from 'bun:test';
import { writeArtifactHold } from '../../core/files/artifacts/write-artifact-hold';
import { buildImageStorage } from '../../impd/build-image-storage';
import { createImage, readImageByName } from '../../impd/images/create-image';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { requireAnswer } from '../../impd/require-answer';
import { requireLiveCredential } from '../../impd/require-live-credential';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/services/build-mock-token-record';
import { writeTokenRecord } from '../../test-utils/services/write-token-record';
import { checkImagePin } from '../access/principal/check-image-pin';
import { updateTokenRecord } from '../access/storage/list-token-records';
import { updateImagePin } from './update-image-pin';

test('it pins the same image twice and returns it', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));
  await updateImagePin(buildImageStorage(ctx.db), 'kept', { isPinned: true, subject: 'tester' });

  const pinned = await updateImagePin(buildImageStorage(ctx.db), 'kept', {
    isPinned: true,
    subject: 'tester',
  });

  expect(pinned?.isPinned).toBeTrue();
});

test.each(['', 'owner\nother'])('it refuses the invalid pin subject %p', async (subject) => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await expect(
    updateImagePin(buildImageStorage(ctx.db), 'kept', { isPinned: true, subject }),
  ).rejects.toThrow();

  const image = await readImageByName(ctx.db, 'kept');

  expect(image?.isPinned).toBeFalse();
});

test('it drops a labelled pin when the caller unpins the image', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, image.id, { holder: 'pin:owner', label: 'reserved' }));

  await updateImagePin(buildImageStorage(ctx.db), 'kept', { isPinned: false, subject: 'owner' });

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select('holder')
    .where('artifact_id', '=', image.id)
    .where('holder', '=', 'pin:owner')
    .execute();

  expect(holds).toStrictEqual([]);
});

test('it refuses a caller whose token row is gone, and leaves the image unpinned', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const pinning = updateImagePin(buildImageStorage(ctx.db), 'kept', {
    isPinned: true,
    subject: 'tester',
    caller: {
      guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
      requirePin: (live, held) => requireAnswer(checkImagePin(live, held)).refPrefix,
    },
  });

  await expect(pinning).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const image = await readImageByName(ctx.db, 'kept');

  expect(image?.isPinned).toBeFalse();
});

test('it reads the caller first in the transaction that writes the pin', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await updateImagePin(buildImageStorage(ctx.db), 'kept', {
    isPinned: true,
    subject: 'tester',
    caller: {
      guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
      requirePin: (live, held) => requireAnswer(checkImagePin(live, held)).refPrefix,
    },
  });

  expect(log.readWriteTransaction('file_holds').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test.each([[null], ['ghcr.io/other/']])(
  'it refuses a queued pin after the caller’s prefix changes to %p',
  async (prefix) => {
    const ctx = await createTestDatabase();

    const token = buildMockTokenRecord({
      grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
      imageRefPrefix: 'ghcr.io/acme/',
    });

    const caller = buildMockPrincipal({
      credentialId: token.id,
      revokedBy: [token.id],
      grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
      imageRefPrefix: 'ghcr.io/acme/',
    });

    const image = buildMockNewImage({
      name: 'dev-base',
      ref: `ghcr.io/acme/app@sha256:${'a'.repeat(64)}`,
    });

    await writeTokenRecord(ctx.db, token, []);
    await createImage(ctx.db, image);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    onTestFinished(() => {
      release.resolve();
    });

    const storage = await openStandaloneAccessTables(ctx.db);

    const updating = updateTokenRecord(storage, token.id, {
      imageRefPrefix: prefix,
      check: async () => {
        entered.resolve();

        await release.promise;

        return null;
      },
    });

    await entered.promise;

    const pinning = updateImagePin(
      buildImageStorage(ctx.db),
      image.name,
      {
        isPinned: true,
        subject: 'scoped',
        caller: {
          guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
          requirePin: (live, held) => requireAnswer(checkImagePin(live, held)).refPrefix,
        },
      },
      'ghcr.io/acme/',
    );

    const refused = expect(pinning).rejects.toMatchObject({ code: 'FORBIDDEN' });

    release.resolve();

    await updating;
    await refused;

    const held = await readImageByName(ctx.db, image.name);

    expect(held?.isPinned).toBeFalse();
  },
);

test('it pins the artifact with a holder of the caller’s own', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await updateImagePin(buildImageStorage(ctx.db), 'kept', { isPinned: true, subject: 'tester' });

  const holders = await ctx.db
    .selectFrom('file_holds')
    .select('holder')
    .where('artifact_id', '=', image.id)
    .where('label', 'is', null)
    .execute();

  expect(holders).toStrictEqual([{ holder: 'pin:tester' }]);
});

test('it unpins a pinned image and drops every pin holder', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));
  await updateImagePin(buildImageStorage(ctx.db), 'kept', { isPinned: true, subject: 'one' });
  await updateImagePin(buildImageStorage(ctx.db), 'kept', { isPinned: true, subject: 'two' });

  const unpinned = await updateImagePin(buildImageStorage(ctx.db), 'kept', {
    isPinned: false,
    subject: 'one',
  });

  expect(unpinned?.isPinned).toBeFalse();
});

test('it keeps a pin that a scoped unpin of a name sharing the artifact does not own', async () => {
  const ctx = await createTestDatabase();

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'open', digest: 'sha256:shared', ref: 'ghcr.io/acme/app:1' }),
  );

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'closed', digest: 'sha256:shared', ref: 'docker.io/other/app:1' }),
  );

  await updateImagePin(buildImageStorage(ctx.db), 'closed', { isPinned: true, subject: 'admin' });

  const unpinned = await updateImagePin(
    buildImageStorage(ctx.db),
    'open',
    { isPinned: false, subject: 'scoped' },
    'ghcr.io/acme/',
  );

  expect(unpinned?.isPinned).toBeTrue();
});

test('it pins an image whose ref starts with the prefix', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept', ref: 'ghcr.io/acme/app:1' }));

  const pinned = await updateImagePin(
    buildImageStorage(ctx.db),
    'kept',
    { isPinned: true, subject: 'tester' },
    'ghcr.io/acme/',
  );

  expect(pinned?.isPinned).toBeTrue();
});

test('it leaves an image whose ref does not start with the prefix as it is', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept', ref: 'docker.io/other/app:1' }));

  const pinned = await updateImagePin(
    buildImageStorage(ctx.db),
    'kept',
    { isPinned: true, subject: 'tester' },
    'ghcr.io/acme/',
  );

  const image = await readImageByName(ctx.db, 'kept');

  expect(pinned).toBeUndefined();
  expect(image?.isPinned).toBeFalse();
});

test('it reads a % in the prefix as itself, not as a wildcard', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept', ref: 'ghcr.io/acme/app:1' }));

  const pinned = await updateImagePin(
    buildImageStorage(ctx.db),
    'kept',
    { isPinned: true, subject: 'tester' },
    'ghcr.io/%',
  );

  expect(pinned).toBeUndefined();
});

test('it returns nothing for a name no image has', async () => {
  const ctx = await createTestDatabase();

  const pinned = await updateImagePin(buildImageStorage(ctx.db), 'missing', {
    isPinned: true,
    subject: 'tester',
  });

  expect(pinned).toBeUndefined();
});
