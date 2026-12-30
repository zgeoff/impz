import { expect, onTestFinished, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import {
  updateTokenRecord,
  writeTokenRecord,
} from '../../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImageLastUsed } from '../../test-utils/platform/seed-image-last-used';
import { readHostGuestArch } from '../arch/read-host-guest-arch';
import {
  countImageDigestUses,
  countImpsUsingImage,
  createImage,
  listImages,
  readImageArtifact,
  readImageArtifactByDigest,
  readImageByDigest,
  readImageByName,
  updateImagePin,
  updateImageReceivedDigest,
  updateImageUse,
} from './create-image';
import { createImp } from './list-imps';
import { readImageByAlias } from './read-image-by-alias';
import { updateImageAlias } from './update-image-alias';
import { writeArtifactHold } from './write-artifact-hold';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('#createImage returns the stored image, a docker image by default', async () => {
  const ctx = await createTestDatabase();

  const image = await createImage(
    ctx.db,
    buildMockNewImage({
      name: 'dev',
      ref: 'imp/hello:latest',
      digest: 'sha256:1111',
      sizeBytes: 2048,
    }),
  );

  expect(image).toStrictEqual({
    id: expect.toBeString(),
    name: 'dev',
    ref: 'imp/hello:latest',
    digest: 'sha256:1111',
    receivedDigest: null,
    source: 'oci',
    sourceImp: null,
    sourceImpID: null,
    sizeBytes: 2048,
    createdAt: expect.toBeValidDate(),
    arch: readHostGuestArch(),
    isPinned: false,
    storageKey: 'sha256:1111',
  });
});

test('#createImage keeps the source imp of a template', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ source: 'imp', sourceImp: 'dev' }));

  expect(image).toMatchObject({ source: 'imp', sourceImp: 'dev' });
});

test('#createImage rejects a duplicate image name', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'dev', digest: 'sha256:1111' }));

  await expect(
    createImage(ctx.db, buildMockNewImage({ name: 'dev', digest: 'sha256:2222' })),
  ).rejects.toThrowWithMessage(Error, /UNIQUE constraint failed/u);
});

test('#createImage stores the architecture an image was built for', async () => {
  const ctx = await createTestDatabase();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  const image = await createImage(ctx.db, buildMockNewImage({ arch: other }));

  expect(image.arch).toBe(other);
});

test('#createImage gives a second name for a digest to the artifact that holds it', async () => {
  const ctx = await createTestDatabase();

  const first = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'one', digest: 'sha256:1111' }),
  );

  const second = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'two', digest: 'sha256:1111' }),
  );

  expect(second.id).toBe(first.id);
});

test('#createImage refuses a name an alias holds', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'base' }));
  await updateImageAlias(ctx.db, 'agent', 'base', {});

  await expect(createImage(ctx.db, buildMockNewImage({ name: 'agent' }))).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#readImageByName finds the image of that name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'dev' }));
  const found = await readImageByName(ctx.db, 'dev');

  expect(found).toStrictEqual(image);
});

test('#readImageByName finds nothing for a name no image has', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'dev' }));

  const found = await readImageByName(ctx.db, 'other');

  expect(found).toBeUndefined();
});

test('#readImageByDigest finds the oldest image of that digest', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'newer', digest: 'sha256:1111' }), 20);
  await createImage(ctx.db, buildMockNewImage({ name: 'older', digest: 'sha256:2222' }), 10);

  await ctx.db.updateTable('artifacts').set({ source_digest: 'sha256:1111' }).execute();

  const found = await readImageByDigest(ctx.db, ['sha256:1111']);

  expect(found?.name).toBe('older');
});

test('#readImageByDigest finds an image by the digest this host recorded for its copy on another host', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'other', digest: 'sha256:2222' }));

  const pulled = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'pulled', digest: 'sha256:1111' }),
  );

  await updateImageReceivedDigest(ctx.db, pulled, 'sha256:3333');

  const found = await readImageByDigest(ctx.db, ['sha256:9999', 'sha256:3333']);

  expect(found?.name).toBe('pulled');
});

test('#readImageByDigest finds nothing for a digest no image has', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  const found = await readImageByDigest(ctx.db, ['sha256:2222']);

  expect(found).toBeUndefined();
});

test('#readImageArtifactByDigest finds an artifact that has lost its last name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  await ctx.db.deleteFrom('artifact_tags').where('artifact_id', '=', image.id).execute();

  const found = await readImageArtifactByDigest(ctx.db, ['sha256:1111']);

  expect(found?.id).toBe(image.id);
});

test('#listImages lists every image by name', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'b', digest: 'sha256:2222' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'a', digest: 'sha256:1111' }));

  const images = await listImages(ctx.db);

  expect(images.map((image) => image.name)).toStrictEqual(['a', 'b']);
});

test('#listImages lists two names of one artifact as two images and leaves out an alias', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1111' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:1111' }));
  await updateImageAlias(ctx.db, 'agent', 'one', {});

  const images = await listImages(ctx.db);

  expect(images.map((image) => image.name)).toStrictEqual(['one', 'two']);
});

test('#updateImageReceivedDigest records the digest of the image as another host received it', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  await updateImageReceivedDigest(ctx.db, image, 'sha256:3333');

  const read = await readImageArtifact(ctx.db, image.id);

  expect(read?.receivedDigest).toBe('sha256:3333');
});

test('#updateImageReceivedDigest records nothing on an artifact whose digest is not the one the send read', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  await updateImageReceivedDigest(ctx.db, { id: image.id, digest: 'sha256:2222' }, 'sha256:3333');

  const read = await readImageArtifact(ctx.db, image.id);

  expect(read?.receivedDigest).toBeNull();
});

test('#countImageDigestUses counts the artifacts that keep the digest', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'a', digest: 'sha256:1111' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'b', digest: 'sha256:1111' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'c', digest: 'sha256:2222' }));

  const count = await countImageDigestUses(ctx.db, 'sha256:1111');

  expect(count).toBe(1);
});

test('#countImpsUsingImage counts the imps made from the image of that name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));
  const other = await createImage(ctx.db, buildMockNewImage({ name: 'other' }));

  await createImp(ctx.db, buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }));

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: other.name, imageArtifactId: other.id, slot: 1, ip: '10.66.0.3' }),
  );

  const count = await countImpsUsingImage(ctx.db, 'base');

  expect(count).toBe(1);
});

test('#updateImageUse never moves a last use back', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web-0a1b2c3' }));

  await updateImageUse(ctx.db, 'id', [image.id], Date.parse('2030-01-02T00:00:00Z'));
  await updateImageUse(ctx.db, 'id', [image.id], Date.parse('2030-01-01T00:00:00Z'));

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt.getTime()).toBe(Date.parse('2030-01-02T00:00:00Z'));
});

test('#updateImageUse records a use of an image named by its received digest', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  await updateImageReceivedDigest(ctx.db, image, 'sha256:3333');
  await seedImageLastUsed(ctx, { atMs: 0 });
  await updateImageUse(ctx.db, 'digest', ['sha256:3333'], Date.parse('2030-01-02T00:00:00Z'));

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt.getTime()).toBe(Date.parse('2030-01-02T00:00:00Z'));
});

test('#updateImageUse records a use of an image by name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 0 });
  await updateImageUse(ctx.db, 'name', ['web'], 50);

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt.getTime()).toBe(50);
});

test('#updateImagePin pins the same image twice and returns it', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));
  await updateImagePin(ctx.db, 'kept', { isPinned: true, subject: 'tester' });

  const pinned = await updateImagePin(ctx.db, 'kept', { isPinned: true, subject: 'tester' });

  expect(pinned?.isPinned).toBeTrue();
});

test.each(['', 'owner\nother'])(
  '#updateImagePin refuses the invalid pin subject %p',
  async (subject) => {
    const ctx = await setupTest();

    await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

    await expect(updateImagePin(ctx.db, 'kept', { isPinned: true, subject })).rejects.toThrow();

    const image = await readImageByName(ctx.db, 'kept');

    expect(image?.isPinned).toBeFalse();
  },
);

test('#readImageByName reports an image with a labelled pin as pinned', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, image.id, { holder: 'pin:owner', label: 'reserved' }));

  const read = await readImageByName(ctx.db, 'kept');

  expect(read?.isPinned).toBeTrue();
});

test('#updateImagePin drops a labelled pin when the caller unpins the image', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, image.id, { holder: 'pin:owner', label: 'reserved' }));

  await updateImagePin(ctx.db, 'kept', { isPinned: false, subject: 'owner' });

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select('holder')
    .where('artifact_id', '=', image.id)
    .where('holder', '=', 'pin:owner')
    .execute();

  expect(holds).toStrictEqual([]);
});

test('#updateImagePin refuses a caller whose token row is gone, and leaves the image unpinned', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const pinning = updateImagePin(ctx.db, 'kept', {
    isPinned: true,
    subject: 'tester',
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  await expect(pinning).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const image = await readImageByName(ctx.db, 'kept');

  expect(image?.isPinned).toBeFalse();
});

test('#updateImagePin reads the caller first in the transaction that writes the pin', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await updateImagePin(ctx.db, 'kept', {
    isPinned: true,
    subject: 'tester',
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(log.readWriteTransaction('artifact_holders').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test.each([[null], ['ghcr.io/other/']])(
  '#updateImagePin refuses a queued pin after the caller’s prefix changes to %p',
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

    const updating = updateTokenRecord(ctx.db, token.id, {
      imageRefPrefix: prefix,
      check: () => {
        entered.resolve();

        return release.promise;
      },
    });

    await entered.promise;

    const pinning = updateImagePin(
      ctx.db,
      image.name,
      {
        isPinned: true,
        subject: 'scoped',
        guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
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

test('#updateImageAlias refuses a caller whose token row is gone, and sets no alias', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const aliasing = updateImageAlias(ctx.db, 'agent', 'base', {
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  await expect(aliasing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const found = await readImageByAlias(ctx.db, 'agent');

  expect(found).toBeUndefined();
});

test('#updateImageAlias reads the caller first in the transaction that writes the alias', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await updateImageAlias(ctx.db, 'agent', 'base', {
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(log.readWriteTransaction('artifact_tags').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#updateImagePin pins the artifact with a holder of the caller’s own', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await updateImagePin(ctx.db, 'kept', { isPinned: true, subject: 'tester' });

  const holders = await ctx.db
    .selectFrom('artifact_holders')
    .select('holder')
    .where('artifact_id', '=', image.id)
    .execute();

  expect(holders).toStrictEqual([{ holder: 'pin:tester' }]);
});

test('#updateImagePin unpins a pinned image and drops every pin holder', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));
  await updateImagePin(ctx.db, 'kept', { isPinned: true, subject: 'one' });
  await updateImagePin(ctx.db, 'kept', { isPinned: true, subject: 'two' });

  const unpinned = await updateImagePin(ctx.db, 'kept', { isPinned: false, subject: 'one' });

  expect(unpinned?.isPinned).toBeFalse();
});

test('#updateImagePin keeps a pin that a scoped unpin of a name sharing the artifact does not own', async () => {
  const ctx = await createTestDatabase();

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'open', digest: 'sha256:shared', ref: 'ghcr.io/acme/app:1' }),
  );

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'closed', digest: 'sha256:shared', ref: 'docker.io/other/app:1' }),
  );

  await updateImagePin(ctx.db, 'closed', { isPinned: true, subject: 'admin' });

  const unpinned = await updateImagePin(
    ctx.db,
    'open',
    { isPinned: false, subject: 'scoped' },
    'ghcr.io/acme/',
  );

  expect(unpinned?.isPinned).toBeTrue();
});

test('#updateImagePin pins an image whose ref starts with the prefix', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept', ref: 'ghcr.io/acme/app:1' }));

  const pinned = await updateImagePin(
    ctx.db,
    'kept',
    { isPinned: true, subject: 'tester' },
    'ghcr.io/acme/',
  );

  expect(pinned?.isPinned).toBeTrue();
});

test('#updateImagePin leaves an image whose ref does not start with the prefix as it is', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept', ref: 'docker.io/other/app:1' }));

  const pinned = await updateImagePin(
    ctx.db,
    'kept',
    { isPinned: true, subject: 'tester' },
    'ghcr.io/acme/',
  );

  const image = await readImageByName(ctx.db, 'kept');

  expect(pinned).toBeUndefined();
  expect(image?.isPinned).toBeFalse();
});

test('#updateImagePin reads a % in the prefix as itself, not as a wildcard', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept', ref: 'ghcr.io/acme/app:1' }));

  const pinned = await updateImagePin(
    ctx.db,
    'kept',
    { isPinned: true, subject: 'tester' },
    'ghcr.io/%',
  );

  expect(pinned).toBeUndefined();
});

test('#updateImagePin returns nothing for a name no image has', async () => {
  const ctx = await createTestDatabase();
  const pinned = await updateImagePin(ctx.db, 'missing', { isPinned: true, subject: 'tester' });

  expect(pinned).toBeUndefined();
});

test('#createImage stamps the time of the database clock when it is given none', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const image = await createImage(ctx.db, buildMockNewImage());

  expect(image.createdAt).toStrictEqual(new Date(1_700_000_000_000));
});
