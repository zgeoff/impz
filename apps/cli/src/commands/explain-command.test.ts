import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildImagePaths,
  buildMockNewImage,
  createHeldMove,
  createImage,
} from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import invariant from 'tiny-invariant';
import { writeHostConfig } from '../config/read-host-config';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-explain-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const env = { HOME: directory, XDG_CONFIG_HOME: directory };

  const writeConfig = (host: Readonly<{ url: string }>, token: string) => {
    writeHostConfig(env, {
      current: 'box',
      hosts: { box: { url: host.url, token } },
    });
  };

  const startHost = async () => {
    const box = await startImpdHost(stack, { env: {} });

    writeConfig(box, box.rootToken);

    return box;
  };

  const startImageHost = async () => {
    const box = await startHost();

    const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

    await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

    await createImage(box.db, image);

    return box;
  };

  const explainOn = (host: Readonly<{ url: string }>, token = 'test-token') => {
    writeConfig(host, token);

    return runCLIInProcess({ args: ['explain', 'dev', '--human'], env });
  };

  return {
    env,
    startHost,
    startImageHost,
    explainOn,
    writeConfig,
    createDevMove: () => createHeldMove(stack, 'dev'),
  };
}

test('it says why a running imp is awake, and when it booted cold', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, { name: 'web' });

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      /^name {8}web\nowner {7}token:root \(host:[0-9a-f]+\)\nstate {7}running\nawake {7}[^\n]+\ncold boots {2}[^\n,]+, a start\n$/u,
    ),
    stderr: '',
    code: 0,
  });
});

test('it counts no wake from memory among the cold boots of a sleeping imp', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, { name: 'web' });

  await box.client.imps.sleep({ name: 'web', waitSeconds: 25 });
  await box.client.imps.wake({ name: 'web', waitSeconds: 25 });
  await box.client.imps.sleep({ name: 'web', waitSeconds: 25 });

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      /^name {8}web\nowner {7}token:root \(host:[0-9a-f]+\)\nstate {7}sleeping\ncold boots {2}[^\n,]+, a start\n$/u,
    ),
    stderr: '',
    code: 0,
  });
});

test('it says why and when a wake booted cold', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, { name: 'web' });

  await box.client.imps.sleep({ name: 'web', waitSeconds: 25 });

  box.fake.queue('load', 'fail');

  await box.client.imps.wake({ name: 'web', waitSeconds: 25 });

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      /^name {8}web\nowner {7}token:root \(host:[0-9a-f]+\)\nstate {7}running\nawake {7}[^\n]+\nlast boot {3}cold boot: wake failed: load failed\ncold boots {2}[^\n,]+, a wake that couldn't use its memory\n {12}[^\n,]+, a start\n$/u,
    ),
    stderr: '',
    code: 0,
  });
});

test('it prints why a wake booted cold as JSON', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, { name: 'web' });

  await box.client.imps.sleep({ name: 'web', waitSeconds: 25 });

  box.fake.queue('load', 'fail');

  await box.client.imps.wake({ name: 'web', waitSeconds: 25 });

  const shown = await runCLIInProcess({
    args: ['explain', 'web'],
    env: ctx.env,
  });

  const stdout: unknown = JSON.parse(shown.stdout);

  expect({ ...shown, stdout }).toStrictEqual({
    stdout: {
      name: 'web',
      owner: { iss: expect.stringMatching(/^host:/v), sub: 'token:root' },
      state: 'running',
      coldBootReason: 'wake failed: load failed',
      awake: { because: expect.any(String), message: expect.any(String) },
      claimed: null,
      parked: null,
      lastColdBoots: [
        { bootID: expect.any(String), cause: 'wake_fallback', at: expect.any(String) },
        { bootID: expect.any(String), cause: 'start', at: expect.any(String) },
      ],
      nextBootIsCold: [],
    },
    stderr: '',
    code: 0,
  });
});

test('it fails for an imp that does not exist', async () => {
  const ctx = await setupTest();

  await ctx.startHost();

  const shown = await runCLIInProcess({
    args: ['explain', 'ghost', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: 'impz: NOT_FOUND: imp ghost not found\n',
    code: 1,
  });
});

test('it fails for an imp the token cannot see', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, { name: 'web' });

  const made = await box.client.tokens.create({
    name: 'reader',
    scope: 'read',
    imps: ['other-*'],
  });

  ctx.writeConfig(box, made.secret);

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: 'impz: NOT_FOUND: imp web not found\n',
    code: 1,
  });
});

test('it lists a pinned and an unpinned checkpoint and what destroying the imp keeps', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, { name: 'web' });

  for (const label of ['good', 'scratch']) {
    await box.client.checkpoints.create({ name: 'web', label, waitSeconds: 25 });
  }

  await box.client.checkpoints.pin({ name: 'web', checkpoint: 'good' });

  const [dropped, kept] = await box.client.checkpoints.list({ name: 'web' });

  invariant(dropped);
  invariant(kept);

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      new RegExp(
        `^name {8}web\\nowner {7}token:root \\(host:[0-9a-f]+\\)\\nstate {7}running\\nawake {7}[^\\n]+\\ncold boots {2}[^\\n]+, a start\\ncheckpoints ${dropped.id} \\(scratch\\), not pinned, [^\\n]+\\n {12}${kept.id} \\(good\\), pinned, [^\\n]+\\ndestroying {2}deletes the disk, ${dropped.id}; keeps ${kept.id}\\n$`,
        'u',
      ),
    ),
    stderr: '',
    code: 0,
  });
});

test('it shows the owner, project and labels of an imp in a project', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, {
    name: 'pr-142',
    project: 'shop',
    labels: { tier: 'web', env: 'dev' },
  });

  const imp = await box.client.imps.get({ name: 'shop/pr-142' });

  const ownerLine = `owner       ${imp.owner?.sub ?? ''} (${imp.owner?.iss ?? ''})\n`;

  const shown = await runCLIInProcess({
    args: ['explain', 'shop/pr-142', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.toStartWith(
      `name        pr-142\nproject     shop\n${ownerLine}labels      tier=web env=dev\nstate       running\n`,
    ),
    stderr: '',
    code: 0,
  });
});

test('it explains the imp in the project, not the imp of that name with no project', async () => {
  const ctx = await setupTest();
  const box = await ctx.startImageHost();

  await createReadyImp(box.client, { name: 'pr-142', project: 'shop' });
  await createReadyImp(box.client, { name: 'pr-142' });

  await box.client.imps.sleep({ name: 'pr-142', waitSeconds: 25 });
  await box.client.imps.wake({ name: 'pr-142', waitSeconds: 25 });
  await box.client.checkpoints.create({ name: 'pr-142', label: 'bare', waitSeconds: 25 });

  const kept = await box.client.checkpoints.create({
    name: 'shop/pr-142',
    label: 'in-shop',
    waitSeconds: 25,
  });

  const shown = await runCLIInProcess({
    args: ['explain', 'shop/pr-142'],
    env: ctx.env,
  });

  expect(JSON.parse(shown.stdout)).toMatchObject({
    name: 'pr-142',
    project: 'shop',
    checkpoints: [{ id: kept.result?.id, label: 'in-shop' }],
  });
});

test('it shows the phase of a move on the host that sends the imp', async () => {
  const ctx = await setupTest();
  const move = await ctx.createDevMove();
  const shown = await ctx.explainOn(move.source);

  expect(shown.stdout.split('\n')).toContain(
    `move        sending to target, offered (ticket ${move.ticket})`,
  );
});

test('it shows why the newest move of an imp was given up', async () => {
  const ctx = await setupTest();
  const move = await ctx.createDevMove();
  const aborted = await move.source.client.moves.abort({ ticket: move.ticket });
  const shown = await ctx.explainOn(move.source);

  expect(aborted.why).toBeTruthy();

  expect(shown.stdout.split('\n')).toContain(
    `move        sending to target, aborted: ${String(aborted.why?.message)} (ticket ${move.ticket})`,
  );
});

test('it shows only the move of an imp that is still on its way here', async () => {
  const ctx = await setupTest();
  const move = await ctx.createDevMove();
  const shown = await ctx.explainOn(move.target);

  expect(shown).toStrictEqual({
    stdout: `move        receiving from source, asking (ticket ${move.ticket})\n`,
    stderr: '',
    code: 0,
  });
});

test('it tells a caller that may not see the imp nothing of its move', async () => {
  const ctx = await setupTest();
  const move = await ctx.createDevMove();

  const token = await move.target.client.tokens.create({
    name: 'limited',
    scope: 'read',
    imps: ['other-*'],
  });

  const shown = await ctx.explainOn(move.target, token.secret);

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: 'impz: NOT_FOUND: imp dev not found\n',
    code: 1,
  });
});

test('it preserves an authentication error when explaining an imp', async () => {
  const ctx = await setupTest();
  const box = await ctx.startHost();
  const shown = await ctx.explainOn(box, 'unrecognized');

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: expect.stringContaining('impz: unauthorized: box'),
    code: 1,
  });
});
