import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildImagePaths,
  buildMockNewImage,
  createImage,
  createMoveHosts,
  createUbuntuImage,
} from '@impz/daemon/test-utils';
import { buildStubCpuCgroups } from '@impz/daemon/test-utils/vm/build-stub-cpu-cgroups';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { writeHostConfig } from '../config/read-host-config';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-explain-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const box = await startImpdHost(stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  writeHostConfig(
    { HOME: directory, XDG_CONFIG_HOME: directory },
    { current: 'box', hosts: { box: { url: box.url, token: box.rootToken } } },
  );

  const env = { HOME: directory, XDG_CONFIG_HOME: directory };

  // the host config a CLI run reads, with a token in place of the root one
  const useToken = (token: string) => {
    writeHostConfig(env, {
      current: 'box',
      hosts: { box: { url: box.url, token } },
    });
  };

  const readImp = (name: string) => box.client.imps.get({ name });

  const startMemoryForkHost = async () => {
    const forkBox = await startImpdHost(stack, {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      cgroups: buildStubCpuCgroups().cgroups,
    });

    forkBox.fake.agent.version = '0.22.0';

    await forkBox.createTestImage('ubuntu');

    return forkBox;
  };

  const startTemplateHost = async () => {
    const templateBox = await startImpdHost(stack, {
      env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    });

    await templateBox.createTestImage('ubuntu');

    return templateBox;
  };

  // two hosts that move imps over sets; the receiver's accept never reaches the sender when
  // `isAcceptHeld` is set
  const startMoveHosts = async (options: Readonly<{ isAcceptHeld: boolean }>) => {
    const accept = { isHeld: false };

    const hosts = await createMoveHosts(stack, {
      source: { env: { IMP_MOVE_SETS: 'true' } },
      target: { env: { IMP_MOVE_SETS: 'true' } },
      receiverHook: (request, forward) => {
        if (options.isAcceptHeld && new URL(request.url).pathname.endsWith('/accept')) {
          accept.isHeld = true;

          return new Promise<Response>(() => {});
        }

        return forward(request);
      },
    });

    await createUbuntuImage(hosts.source);
    await createUbuntuImage(hosts.target);

    const ubuntu = await hosts.source.images.resolveImage('ubuntu');

    await hosts.source.imps.createImp({ name: 'dev', image: ubuntu, diskMib: 1 });
    await hosts.source.client.imps.stop({ name: 'dev' });

    return Object.assign(hosts, { accept });
  };

  // the CLI of a test reads the host that a run names
  const explainOn = (host: Readonly<{ url: string }>, token = 'test-token') => {
    writeHostConfig(env, {
      current: 'box',
      hosts: { box: { url: host.url, token } },
    });

    return runCLIInProcess({ args: ['explain', 'dev', '--human'], env });
  };

  return {
    box,
    env,
    explainOn,
    useToken,
    readImp,
    startMemoryForkHost,
    startTemplateHost,
    startMoveHosts,
  };
}

test('it shows a new imp’s first boot as cold, not restored', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'web' });

  const imp = await ctx.readImp('web');

  const ownerLine = `owner       ${imp.owner?.sub ?? ''} (${imp.owner?.iss ?? ''})\n`;

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: `name        web\n${ownerLine}state       running\nlast boot   cold boot\n`,
    stderr: '',
    code: 0,
  });
});

test('it shows a woken imp’s last boot as restored from memory', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'web' });

  await ctx.box.client.imps.sleep({ name: 'web' });
  await ctx.box.client.imps.wake({ name: 'web' });

  const imp = await ctx.readImp('web');

  const ownerLine = `owner       ${imp.owner?.sub ?? ''} (${imp.owner?.iss ?? ''})\n`;

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: `name        web\n${ownerLine}state       running\nlast boot   restored from memory\n`,
    stderr: '',
    code: 0,
  });
});

test('it shows the last boot of a sleeping imp', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'web' });

  await ctx.box.client.imps.sleep({ name: 'web' });
  await ctx.box.client.imps.wake({ name: 'web' });
  await ctx.box.client.imps.sleep({ name: 'web' });

  const imp = await ctx.readImp('web');

  const ownerLine = `owner       ${imp.owner?.sub ?? ''} (${imp.owner?.iss ?? ''})\n`;

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: `name        web\n${ownerLine}state       sleeping\nlast boot   restored from memory\n`,
    stderr: '',
    code: 0,
  });
});

test('it shows a failed memory load as a fallback, with its detail and time', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'web' });

  await ctx.box.client.imps.sleep({ name: 'web' });

  ctx.box.fake.queue('load', 'fail');

  await ctx.box.client.imps.wake({ name: 'web' });

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      /^name {8}web\nowner {7}token:root \(host:[0-9a-f]+\)\nstate {7}running\nlast boot {3}cold boot: wake failed: load failed\nfallback {4}load-failed\ndetail {6}wake failed: load failed\noom kill {4}no\nat {10}\d{4}-\d\d-\d\dT[\d:.]+Z\nmemory kept no\n$/u,
    ),
    stderr: '',
    code: 0,
  });
});

test('it prints the fallback as JSON as the API sends it', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'web' });

  await ctx.box.client.imps.sleep({ name: 'web' });

  ctx.box.fake.queue('load', 'fail');

  await ctx.box.client.imps.wake({ name: 'web' });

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
      lastBoot: { cause: 'cold', reason: 'wake failed: load failed' },
      fallback: {
        reason: {
          code: 'load-failed',
          detail: 'wake failed: load failed',
          isOomKill: false,
        },
        atMs: expect.any(Number),
        isMemoryKept: false,
      },
    },
    stderr: '',
    code: 0,
  });
});

test('it fails for an imp that does not exist', async () => {
  const ctx = await setupTest();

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

  await createReadyImp(ctx.box.client, { name: 'web' });

  const made = await ctx.box.client.tokens.create({
    name: 'reader',
    scope: 'read',
    imps: ['other-*'],
  });

  ctx.useToken(made.secret);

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

  await createReadyImp(ctx.box.client, { name: 'web' });

  const kept = await ctx.box.client.checkpoints.create({ name: 'web', label: 'good' });
  const dropped = await ctx.box.client.checkpoints.create({ name: 'web', label: 'scratch' });

  await ctx.box.client.checkpoints.pin({ name: 'web', checkpoint: kept.id });

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      new RegExp(
        `^name {8}web\\nowner {7}token:root \\(host:[0-9a-f]+\\)\\nstate {7}running\\nlast boot {3}cold boot\\ncheckpoints ${dropped.id} \\(scratch\\), not pinned, [^\\n]+\\n {12}${kept.id} \\(good\\), pinned, [^\\n]+\\ndestroying {2}deletes the disk, ${dropped.id}; keeps ${kept.id}\\n$`,
        'u',
      ),
    ),
    stderr: '',
    code: 0,
  });
});

test('it shows the owner, project and labels of an imp in a project', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, {
    name: 'pr-142',
    project: 'shop',
    labels: { tier: 'web', env: 'dev' },
  });

  const imp = await ctx.readImp('shop/pr-142');

  const ownerLine = `owner       ${imp.owner?.sub ?? ''} (${imp.owner?.iss ?? ''})\n`;

  const shown = await runCLIInProcess({
    args: ['explain', 'shop/pr-142', '--human'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: `name        pr-142\nproject     shop\n${ownerLine}labels      tier=web env=dev\nstate       running\nlast boot   cold boot\n`,
    stderr: '',
    code: 0,
  });
});

test('it explains the imp in the project, not the imp of that name with no project', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.box.client, { name: 'pr-142', project: 'shop' });
  await createReadyImp(ctx.box.client, { name: 'pr-142' });

  await ctx.box.client.imps.sleep({ name: 'pr-142' });
  await ctx.box.client.imps.wake({ name: 'pr-142' });
  await ctx.box.client.checkpoints.create({ name: 'pr-142', label: 'bare' });

  const kept = await ctx.box.client.checkpoints.create({ name: 'shop/pr-142', label: 'in-shop' });

  const shown = await runCLIInProcess({
    args: ['explain', 'shop/pr-142'],
    env: ctx.env,
  });

  expect(JSON.parse(shown.stdout)).toMatchObject({
    name: 'pr-142',
    project: 'shop',
    lastBoot: { cause: 'cold' },
    checkpoints: [{ id: kept.id, label: 'in-shop' }],
  });
});

test('it says a woken memory fork restored from a memory fork', async () => {
  const ctx = await setupTest();
  const forkBox = await ctx.startMemoryForkHost();

  await createReadyImp(forkBox.client, { name: 'dev' });

  await forkBox.client.imps.fork({ source: 'dev', name: 'dev-b', memory: true });
  await forkBox.client.imps.wake({ name: 'dev-b' });

  const shown = await runCLIInProcess({
    args: ['explain', 'dev-b', '--human'],
    env: { ...ctx.env, IMP_URL: forkBox.url, IMP_TOKEN: forkBox.rootToken },
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringContaining(
      'last boot   restored from a memory fork, with a new identity\n',
    ),
    stderr: '',
    code: 0,
  });
});

test('it prints restoredFrom fork as JSON for a woken memory fork', async () => {
  const ctx = await setupTest();
  const forkBox = await ctx.startMemoryForkHost();

  await createReadyImp(forkBox.client, { name: 'dev' });

  await forkBox.client.imps.fork({ source: 'dev', name: 'dev-b', memory: true });
  await forkBox.client.imps.wake({ name: 'dev-b' });

  const shown = await runCLIInProcess({
    args: ['explain', 'dev-b'],
    env: { ...ctx.env, IMP_URL: forkBox.url, IMP_TOKEN: forkBox.rootToken },
  });

  const stdout: unknown = JSON.parse(shown.stdout);

  expect({ ...shown, stdout }).toStrictEqual({
    stdout: expect.objectContaining({
      name: 'dev-b',
      lastBoot: { cause: 'restored', restoredFrom: 'fork' },
    }),
    stderr: '',
    code: 0,
  });
});

test('it says an imp booted from a template restored from a boot template', async () => {
  const ctx = await setupTest();
  const templateBox = await ctx.startTemplateHost();

  await createReadyImp(templateBox.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(templateBox.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await templateBox.stopBootTemplates();

  await createReadyImp(templateBox.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const shown = await runCLIInProcess({
    args: ['explain', 'second', '--human'],
    env: { ...ctx.env, IMP_URL: templateBox.url, IMP_TOKEN: templateBox.rootToken },
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringContaining('last boot   restored from a boot template\n'),
    stderr: '',
    code: 0,
  });
});

test('it prints restoredFrom template as JSON for an imp booted from a template', async () => {
  const ctx = await setupTest();
  const templateBox = await ctx.startTemplateHost();

  await createReadyImp(templateBox.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(templateBox.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await templateBox.stopBootTemplates();

  await createReadyImp(templateBox.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const shown = await runCLIInProcess({
    args: ['explain', 'second'],
    env: { ...ctx.env, IMP_URL: templateBox.url, IMP_TOKEN: templateBox.rootToken },
  });

  const stdout: unknown = JSON.parse(shown.stdout);

  expect({ ...shown, stdout }).toStrictEqual({
    stdout: expect.objectContaining({
      name: 'second',
      lastBoot: { cause: 'cold', restoredFrom: 'template' },
    }),
    stderr: '',
    code: 0,
  });
});

test('it shows the ticket, phase and outcome of an imp that a move over a set holds, on the sender', async () => {
  const ctx = await setupTest();
  const hosts = await ctx.startMoveHosts({ isAcceptHeld: true });

  const started = await hosts.source.moves.start({
    target: { kind: 'name', name: 'dev' },
    to: hosts.targetIssuer,
  });

  await waitFor(() => {
    expect(hosts.accept.isHeld).toBeTrue();
  });

  const shown = await ctx.explainOn(hosts.source);

  expect(shown.stdout.split('\n')).toContain(
    `move        ticket ${started.ticketId}, phase fetched, outcome pending, to ${hosts.targetIssuer}`,
  );
});

test('it shows the ticket of an aborted move over a set as aborted, after the abort clears the mark', async () => {
  const ctx = await setupTest();
  const hosts = await ctx.startMoveHosts({ isAcceptHeld: false });

  const started = await hosts.source.moves.start({
    target: { kind: 'name', name: 'dev' },
    to: hosts.targetIssuer,
  });

  await hosts.source.client.moves.abort({ name: 'dev' });

  const shown = await ctx.explainOn(hosts.source);

  expect(shown.stdout.split('\n')).toContain(
    `move        ticket ${started.ticketId}, phase open, outcome aborted, to ${hosts.targetIssuer}`,
  );
});

test('it shows the ticket and sender of the staged imp of a move over a set, on the receiver', async () => {
  const ctx = await setupTest();
  const hosts = await ctx.startMoveHosts({ isAcceptHeld: true });

  ignoreRejection(
    hosts.source.client.moves.send({ name: 'dev', to: hosts.targetIssuer }),
    'the held accept keeps the move open, and the test reads only its status',
  );

  const status = await waitFor(async () => {
    const read = await hosts.target.client.moves.status({ name: 'dev' });

    if (read.receive === undefined || read.receive === null) {
      throw new Error('the receiver has not staged the imp');
    }

    return read;
  });

  await expect(hosts.target.client.imps.get({ name: 'dev' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'imp dev not found',
    data: { kind: 'imp', name: 'dev' },
  });

  hosts.target.advance(25 * 60 * 60 * 1000);

  const shown = await ctx.explainOn(hosts.target);

  expect(shown.stdout.trim().split('\n')).toHaveLength(1);

  expect(shown.stdout.split('\n')).toContain(
    `move        receiving from ${hosts.sourceIssuer} (ticket ${status.receive?.ticketId ?? ''})`,
  );
});

test('it keeps a staged move indistinguishable from a missing imp outside the reader’s scope', async () => {
  const ctx = await setupTest();
  const hosts = await ctx.startMoveHosts({ isAcceptHeld: true });

  const token = await hosts.target.client.tokens.create({
    name: 'limited',
    scope: 'read',
    imps: ['other-*'],
  });

  ignoreRejection(
    hosts.source.client.moves.send({ name: 'dev', to: hosts.targetIssuer }),
    'the receiver holds the accept while the reader checks the staged copy',
  );

  await waitFor(async () => {
    const status = await hosts.target.client.moves.status({ name: 'dev' });

    expect(status.receive).toBeTruthy();
  });

  const shown = await ctx.explainOn(hosts.target, token.secret);

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: 'impz: NOT_FOUND: imp dev not found\n',
    code: 1,
  });
});

test('it preserves an authentication error when explaining an imp', async () => {
  const ctx = await setupTest();
  const shown = await ctx.explainOn(ctx.box, 'unrecognized');

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: expect.stringContaining('impz: unauthorized: box'),
    code: 1,
  });
});
