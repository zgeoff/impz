import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '@impz/e2e-harness/config';
import { E2E_IMAGES } from '@impz/e2e-harness/e2e-images';
import {
  REPO_ROOT,
  instance,
  readImpdLogSince,
  readToken,
  runChecked,
} from '@impz/e2e-harness/instance';
import { readThroughProxy } from '@impz/e2e-harness/read-through-proxy';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImageIfPresent, removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { runConsole } from '@impz/e2e-harness/run-console';
import {
  createInstanceClient,
  listImageNames,
  readImpUrls,
  requireImp,
  runImp,
  runInImp,
  runShellInImp,
  tryImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { runRawBuild, writeBuildContext } from '@impz/e2e-harness/write-build-context';
import { writeMetric } from '@impz/e2e-harness/write-metric';

// One stack for every release, so each imp goes before the image it boots.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  // Under the repo: dev.sh mounts it at the same path in the container, so
  // `--on-host` finds the directory on impd's host.
  await mkdir(join(REPO_ROOT, '.cache', 'e2e'), { recursive: true });

  const buildRoot = await mkdtemp(join(REPO_ROOT, '.cache', 'e2e', 'build-'));

  stack.defer(() => rm(buildRoot, { recursive: true, force: true }));

  return { prefix: getSuitePrefix('images'), stack, client, buildRoot };
}

test(
  'it builds images/examples/hello from its pinned base in a builder, and the imp serves its page through the proxy',
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}hello`;
    const helloDir = join(REPO_ROOT, 'images', 'examples', 'hello');

    const dockerfile = await readFile(join(helloDir, 'Dockerfile'), 'utf8');

    const ref = /^FROM (?<ref>\S+)$/mv.exec(dockerfile)?.groups?.['ref'] ?? '';
    const digest = ref.slice(ref.indexOf('@'));
    const started = Date.now();

    const since = new Date();

    await runImp('image', 'build', helloDir, '--name', name);

    registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));
    writeMetric('imageBuildHelloMs', Date.now() - started);

    const log = await readImpdLogSince(since);
    const images = await listImageNames();

    expect(digest).toStartWith('@sha256:');
    expect(log).toContain(`pinned FROM ${ref} as ghcr.io/zgeoff/imp-base${digest}`);
    expect(log).toContain(`INFO impd.image image build ${name}: pins=`);
    expect(images).toContain(name);

    await runImp('new', name, '--image', name, '--memory', '1024');

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);

    const row = await requireImp(name);
    const urls = await readImpUrls(name);
    const page = await readFile(join(helloDir, 'rootfs', 'srv', 'hello', 'index.html'), 'utf8');

    const body = await waitFor(`${name} to serve its page`, async () => {
      const served = await readThroughProxy(name);

      if (served !== page.trim()) {
        throw new Error(`not its page yet: ${served.slice(0, 80)}`);
      }

      return served;
    });

    expect(urls.local).toBe(row.url);
    expect(body).toBe(page.trim());
  },
  // oxlint-disable-next-line zgeoff/max-test-timeout -- 29-43 s on CI, past 60 s in 2 of 5 runs; floor: a base pin of about 10 s, then a build whose RUN step runs apt-get from the network
  { timeout: 120_000 },
);

test('it brings an uploaded context’s files, ENV and WORKDIR into the imp less what .dockerignore drops, and removes the image only once no imp boots it', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}built`;

  const directory = await writeBuildContext(
    ctx.buildRoot,
    'upload',
    `FROM ${E2E_IMAGES.alpine}\nRUN echo built > /etc/e2e-marker\nENV E2E=yes\nWORKDIR /srv\nCOPY . /srv/ctx/\n`,
  );

  await writeFile(join(directory, '.dockerignore'), '*.secret\n');
  await writeFile(join(directory, 'kept.txt'), 'kept');
  await writeFile(join(directory, 'dropped.secret'), 'dropped');

  const built = await tryImp(['image', 'build', directory, '--name', name]);

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  const images = await listImageNames();

  // Off a terminal, the CLI prints the stream's phases and the build's own output on stderr.
  expect(built.exitCode).toBe(0);
  expect(built.stderr).toInclude('impz image build: building, 0m00s\n');
  expect(built.stderr).toInclude('impz image build: unpacking, ');
  expect(built.stderr).toMatch(/^#\d+ \[2\/4\] RUN echo built > \/etc\/e2e-marker$/mu);
  expect(images).toContain(name);

  await runImp('new', name, '--image', name, '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const seen = await runShellInImp(name, 'cat /etc/e2e-marker; echo "$E2E"; pwd; ls ctx');

  const session = await runConsole(name, [
    { after: null, line: 'echo console-$((2 + 2))' },
    { after: 'console-4', line: 'exit 4' },
  ]);

  expect(seen).toBe('built\nyes\n/srv\nDockerfile\nkept.txt');
  expect(session.exitCode).toBe(4);

  const refused = await tryImp(['image', 'rm', name]);
  const kept = await listImageNames();

  expect(refused).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `impz: CONFLICT: image ${name} is used by 1 imp(s)\n`,
  });

  expect(kept).toContain(name);

  await runImp('image', 'build', directory, '--name', name, '--on-host');
  await runImp('rm', name);
  await runImp('image', 'rm', name);

  const after = await listImageNames();

  expect(after).not.toContain(name);
});

test('it keeps a file capability through the build: nobody binds port 80 with it, and not without', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}caps`;

  // A copy named busybox-* still takes the applet as its first argument.
  const directory = await writeBuildContext(
    ctx.buildRoot,
    'caps',
    `FROM ${E2E_IMAGES.alpine}\nRUN apk add --no-cache libcap && cp /bin/busybox /usr/local/bin/busybox-lowbind && setcap cap_net_bind_service+ep /usr/local/bin/busybox-lowbind\n`,
  );

  await runImp('image', 'build', directory, '--name', name);

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  await runImp('new', name, '--image', name, '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const getcap = await runInImp(name, 'getcap', '/usr/local/bin/busybox-lowbind');

  // nc listens until timeout's TERM, 143 in busybox; a refused bind exits 1.
  const withCap = await runShellInImp(
    name,
    `su -s /bin/sh nobody -c 'timeout 1 busybox-lowbind nc -l -p 80' 2>&1; echo "exit=$?"`,
  );

  const without = await runShellInImp(
    name,
    `su -s /bin/sh nobody -c 'timeout 1 busybox nc -l -p 80' 2>&1; echo "exit=$?"`,
  );

  expect(getcap).toBe('/usr/local/bin/busybox-lowbind cap_net_bind_service=ep');
  expect(withCap).not.toContain('Permission denied');
  expect(withCap).toContain('exit=143');
  expect(without).toContain('nc: bind: Permission denied');
});

test('it leaves out what .dockerignore drops from a build from a host path, as an upload does', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}onhost`;

  const directory = await writeBuildContext(
    ctx.buildRoot,
    'on-host',
    `FROM ${E2E_IMAGES.busybox}\nCOPY . /ctx/\n`,
  );

  await writeFile(join(directory, '.dockerignore'), '*.secret\n');
  await writeFile(join(directory, 'kept.txt'), 'kept');
  await writeFile(join(directory, 'dropped.secret'), 'dropped');
  await runImp('image', 'build', directory, '--name', name, '--on-host', '--file', './Dockerfile');

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  await runImp('new', name, '--image', name, '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const listed = await runInImp(name, 'ls', '/ctx');

  expect(listed.trim().split('\n')).toStrictEqual(['Dockerfile', 'kept.txt']);
});

test('it builds with the pinned frontend whatever a # syntax= line names', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}syntax`;

  const directory = await writeBuildContext(
    ctx.buildRoot,
    'syntax',
    `# syntax=example.invalid/not-a-frontend:1\nFROM ${E2E_IMAGES.busybox}\nRUN --mount=type=cache,target=/c true\n`,
  );

  // A frontend from the line would fail to resolve example.invalid.
  const built = await tryImp(['image', 'build', directory, '--name', name]);

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  const images = await listImageNames();

  expect(built).toStrictEqual({
    exitCode: 0,
    stdout: expect.toBeString(),
    stderr: expect.toSatisfy((stderr: string) => !stderr.includes('example.invalid')),
  });

  expect(images).toContain(name);
});

test('it still extracts a local ADD of a tar, and builds COPY --from a stage and from an image by digest', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}localadd`;

  await runChecked(['docker', 'pull', '--quiet', E2E_IMAGES.busybox]);

  const inspected = await runChecked([
    'docker',
    'image',
    'inspect',
    '--format',
    '{{range .RepoDigests}}{{println .}}{{end}}',
    E2E_IMAGES.busybox,
  ]);

  // The host's store can list a Docker Hub digest reference beside the mirror's, so pick the mirror's.
  const mirrorDigest = inspected
    .split('\n')
    .find((line) => line.startsWith(`${E2E_IMAGES.busybox.split(':')[0]}@`));

  expect(mirrorDigest).toBeDefined();

  const directory = await writeBuildContext(
    ctx.buildRoot,
    'local-add',
    [
      `FROM ${E2E_IMAGES.busybox} AS build`,
      'RUN echo staged > /staged',
      `FROM ${E2E_IMAGES.busybox}`,
      'ADD files.tar /extracted/',
      'COPY --from=build /staged /staged',
      `COPY --from=${mirrorDigest} /bin/busybox /copied-busybox`,
      `RUN --mount=type=bind,from=${E2E_IMAGES.busybox},target=/m test -x /m/bin/busybox`,
    ].join('\n'),
  );

  await writeFile(join(directory, 'inner.txt'), 'inside the tar\n');
  await runChecked(['tar', '-C', directory, '-cf', join(directory, 'files.tar'), 'inner.txt']);
  await runImp('image', 'build', directory, '--name', name);

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  await runImp('new', name, '--image', name, '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const seen = await runShellInImp(
    name,
    'cat /extracted/inner.txt /staged; test -x /copied-busybox && echo copied',
  );

  expect(seen.trim().split('\n')).toStrictEqual(['inside the tar', 'staged', 'copied']);
});

test('it builds a raw upload whose only Dockerfile is a lowercase dockerfile, as the frontend falls back to it', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}lower`;
  const directory = join(ctx.buildRoot, 'lowercase');

  await mkdir(directory);

  await writeFile(
    join(directory, 'dockerfile'),
    `FROM ${E2E_IMAGES.busybox}\nRUN echo lower > /which\n`,
  );

  const token = await readToken();

  const built = await runRawBuild({
    apiUrl: instance.apiUrl,
    token,
    directoryPath: directory,
    files: ['dockerfile'],
    name,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  expect(built.name).toBe(name);

  await runImp('new', name, '--image', name, '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const which = await runInImp(name, 'cat', '/which');

  expect(which.trim()).toBe('lower');
});

// The engine reads neither ignore file from a context sent as the body; the
// CLI applies them as it packs.
test('it applies no ignore file to a raw upload, Dockerfile.dockerignore included', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}ignores`;

  const directory = await writeBuildContext(
    ctx.buildRoot,
    'ignore-names',
    `FROM ${E2E_IMAGES.busybox}\nCOPY . /ctx/\n`,
  );

  await writeFile(join(directory, 'Dockerfile.dockerignore'), 'by-dockerfile.txt\n');
  await writeFile(join(directory, '.dockerignore'), 'by-default.txt\n');
  await writeFile(join(directory, 'by-dockerfile.txt'), 'x');
  await writeFile(join(directory, 'by-default.txt'), 'y');

  const token = await readToken();

  const built = await runRawBuild({
    apiUrl: instance.apiUrl,
    token,
    directoryPath: directory,
    files: [
      'Dockerfile',
      'Dockerfile.dockerignore',
      '.dockerignore',
      'by-dockerfile.txt',
      'by-default.txt',
    ],
    name,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  expect(built.name).toBe(name);

  await runImp('new', name, '--image', name, '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const listed = await runInImp(name, 'ls', '-A', '/ctx');

  expect(listed.trim().split('\n')).toStrictEqual([
    '.dockerignore',
    'Dockerfile',
    'Dockerfile.dockerignore',
    'by-default.txt',
    'by-dockerfile.txt',
  ]);
});
