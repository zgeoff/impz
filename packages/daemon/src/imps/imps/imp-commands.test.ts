import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { updateImage } from '../../platform/db/create-image';
import { readImpByName } from '../../platform/db/list-imps';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('it logs the create of an imp named like an area under the imps area, with the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'gc' });

  expect(ctx.logs).toContainEqual(expect.toStartWith('INFO impd.imps imp=gc created in '));
  expect(ctx.logs).not.toContainEqual(expect.toInclude(' impd.gc '));
});

test('it keeps the digest an imp cloned from after its image row takes a new digest', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  await ctx.imps.createImp({ name: 'dev' });

  await updateImage(ctx.db, image.id, {
    ref: image.ref,
    digest: `sha256:${'e'.repeat(64)}`,
    sizeBytes: image.sizeBytes,
  });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.imageDigest).toBe(image.digest);
});

test('it removes the tap an imp booted with when it destroys the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const [booted] = ctx.taps;

  invariant(booted !== undefined);

  await ctx.imps.destroyImp('dev');

  expect(ctx.removedTaps).toStrictEqual([booted]);
});

test('it removes the jail of a stopped imp that holds no VM when it destroys the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp('dev');

  const removedBefore = ctx.fake.removedJails.length;

  await ctx.imps.destroyImp('dev');

  expect(ctx.fake.removedJails.slice(removedBefore)).toStrictEqual([created.id]);
});

test('it keeps the imp’s id through a sleep and a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const slept = await ctx.imps.sleepImp('dev');
  const woken = await ctx.imps.wakeImp('dev');
  const record = await readImpByName(ctx.db, 'dev');

  expect([slept.state, woken.state]).toStrictEqual(['sleeping', 'running']);
  expect([slept.id, woken.id, record?.id]).toStrictEqual([created.id, created.id, created.id]);
});

test('it refuses to create an imp from an image of another architecture, naming both', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('foreign', other);

  expect(ctx.imps.createImp({ name: 'dev', image: 'foreign' })).rejects.toThrowWithMessage(
    Error,
    `image foreign is for ${other}, and this host boots ${host} guests`,
  );
});

test('it refuses to wake an imp whose disk came from an image of another architecture, naming both', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('ubuntu');

  const foreign = await ctx.createTestImage('foreign', other);

  await ctx.imps.createImp({ name: 'dev', imageDigest: foreign.digest });
  await ctx.imps.sleepImp('dev');

  expect(ctx.imps.wakeImp('dev')).rejects.toThrowWithMessage(
    Error,
    `the image of imp dev, foreign is for ${other}, and this host boots ${host} guests`,
  );
});

test('it refuses to start a stopped imp whose disk came from an image of another architecture, naming both', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('ubuntu');

  const foreign = await ctx.createTestImage('foreign', other);

  await ctx.imps.createImp({ name: 'dev', imageDigest: foreign.digest });
  await ctx.imps.stopImp('dev');

  expect(ctx.imps.startImp('dev')).rejects.toThrowWithMessage(
    Error,
    `the image of imp dev, foreign is for ${other}, and this host boots ${host} guests`,
  );
});

test('it wakes an imp whose image row has since taken a new digest and another architecture', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();

  const image = await ctx.createTestImage('ubuntu');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.sleepImp('dev');

  await updateImage(ctx.db, image.id, {
    ref: image.ref,
    digest: `sha256:${'e'.repeat(64)}`,
    sizeBytes: image.sizeBytes,
    arch: host === 'x86_64' ? 'arm64' : 'x86_64',
  });

  const woken = await ctx.imps.wakeImp('dev');

  expect(woken.state).toBe('running');
});
