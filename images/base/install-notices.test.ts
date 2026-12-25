import { expect, onTestFinished, test } from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

function setupTest() {
  const base = import.meta.dir;
  const prefix = join(tmpdir(), 'imp-install-notices-');
  const created = realpathSync(mkdtempSync(prefix));

  onTestFinished(() => {
    rmSync(created, { recursive: true, force: true });
  });

  const bin = join(created, 'bin');
  const notices = join(created, 'notices');
  const doc = join(created, 'doc');
  const fetches = join(created, 'fetches');

  const expected = [
    { packageName: 'docker-ce', file: 'LICENSE' },
    { packageName: 'docker-ce', file: 'NOTICE' },
    { packageName: 'docker-ce-cli', file: 'LICENSE' },
    { packageName: 'docker-ce-cli', file: 'NOTICE' },
    { packageName: 'docker-buildx-plugin', file: 'LICENSE' },
  ];

  // The one version folder the repo keeps for a package.
  const readVersion = (packageName: string) => {
    const [version] = readdirSync(join(base, 'notices', packageName));

    return version ?? '';
  };

  const sourceOf = (packageName: string, file: string) => {
    const version = readVersion(packageName);

    return join(notices, packageName, version, file);
  };

  mkdirSync(bin);

  // A copy of the repo's notices that a test can break, readable only by its owner, as a
  // checkout under umask 077 leaves them.
  cpSync(join(base, 'notices'), notices, { recursive: true });

  for (const notice of expected) {
    chmodSync(sourceOf(notice.packageName, notice.file), 0o600);
  }

  // dpkg-query answers with the version the Dockerfile pins for each package, and a download
  // records itself and fails, as it would in the build's network-less step.
  const fakes: Record<string, string> = {
    'dpkg-query': `#!/bin/sh
for last; do :; done
case "$last" in
  docker-ce) arg=DOCKER_CE_VERSION ;;
  docker-ce-cli) arg=DOCKER_CE_CLI_VERSION ;;
  docker-buildx-plugin) arg=BUILDX_VERSION ;;
  *) exit 1 ;;
esac
sed -n "s/^ARG $arg=//p" "${join(base, 'Dockerfile')}"
`,
    curl: `#!/bin/sh\necho "curl $*" >> "${fetches}"\nexit 1\n`,
    wget: `#!/bin/sh\necho "wget $*" >> "${fetches}"\nexit 1\n`,
  };

  for (const [name, body] of Object.entries(fakes)) {
    const path = join(bin, name);

    writeFileSync(path, body);
    chmodSync(path, 0o755);
  }

  return {
    expected,
    readVersion,
    sourceOf,
    repoCopyOf: (packageName: string, file: string) => {
      const version = readVersion(packageName);

      return join(base, 'notices', packageName, version, file);
    },
    installedOf: (packageName: string, file: string) => join(doc, packageName, file),
    readFetched: () => existsSync(fetches),

    // Each RUN instruction of the Dockerfile on one line, as the builder reads it: comment lines
    // dropped, continuations joined and runs of whitespace cut to one space.
    readRunSteps: () => {
      const text = readFileSync(join(base, 'Dockerfile'), 'utf8');
      const lines = text.split('\n').filter((line) => !line.trimStart().startsWith('#'));
      const joined = lines.join('\n').replaceAll('\\\n', ' ');

      return joined
        .split('\n')
        .map((line) => line.replaceAll(/\s+/gv, ' ').trim())
        .filter((line) => line.startsWith('RUN '));
    },
    run: async () => {
      const path = `${bin}:${process.env['PATH'] ?? ''}`;

      const result = await $`${join(base, 'install-notices.sh')} ${notices} ${doc}`
        .env({ ...process.env, PATH: path })
        .nothrow()
        .quiet();

      return { exitCode: result.exitCode, stderr: result.stderr.toString() };
    },
  };
}

test('it installs each repo notice byte for byte, readable by every user, with no download', async () => {
  const ctx = setupTest();

  const result = await ctx.run();

  expect(result).toStrictEqual({ exitCode: 0, stderr: '' });

  for (const notice of ctx.expected) {
    const installed = ctx.installedOf(notice.packageName, notice.file);

    expect(readFileSync(installed)).toStrictEqual(
      readFileSync(ctx.repoCopyOf(notice.packageName, notice.file)),
    );

    expect(statSync(installed).mode & 0o777).toBe(0o644);
  }

  expect(ctx.readFetched()).toBe(false);
});

test('it fails on a missing notice and names the upstream URL to fetch it from', async () => {
  const ctx = setupTest();
  const version = ctx.readVersion('docker-ce');

  rmSync(ctx.sourceOf('docker-ce', 'LICENSE'));

  const result = await ctx.run();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: `install-notices: images/base/notices/docker-ce/${version}/LICENSE is missing or empty: fetch it from https://raw.githubusercontent.com/moby/moby/docker-v${version}/LICENSE, read it, and drop the folder of the old version\n`,
  });

  expect(ctx.readFetched()).toBe(false);
});

test('it fails on an empty notice', async () => {
  const ctx = setupTest();
  const version = ctx.readVersion('docker-buildx-plugin');

  writeFileSync(ctx.sourceOf('docker-buildx-plugin', 'LICENSE'), '');

  const result = await ctx.run();

  expect(result).toStrictEqual({
    exitCode: 1,
    stderr: `install-notices: images/base/notices/docker-buildx-plugin/${version}/LICENSE is missing or empty: fetch it from https://raw.githubusercontent.com/docker/buildx/v${version}/LICENSE, read it, and drop the folder of the old version\n`,
  });
});

test('it is the only step of the Dockerfile that installs the notices, and it runs with no network', () => {
  const ctx = setupTest();
  const steps = ctx.readRunSteps();

  expect(steps).toContain(
    'RUN --network=none --mount=type=bind,source=notices,target=/tmp/notices --mount=type=bind,source=install-notices.sh,target=/tmp/install-notices.sh /tmp/install-notices.sh /tmp/notices /usr/share/doc',
  );

  expect(steps.filter((step) => step.includes('/usr/share/doc'))).toHaveLength(1);
});

test('it leaves no step of the Dockerfile that downloads from GitHub', () => {
  const ctx = setupTest();
  const steps = ctx.readRunSteps();

  expect(steps.filter((step) => /github(?:usercontent)?\.com/v.test(step))).toStrictEqual([]);
});
