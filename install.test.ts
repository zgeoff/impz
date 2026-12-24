import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubGhAttestation } from '@impz/shared/test-utils/create-stub-gh-attestation';
import { createStubShasum } from '@impz/shared/test-utils/create-stub-shasum';
import { createStubUname } from '@impz/shared/test-utils/create-stub-uname';
import { startStubGithubReleases } from '@impz/shared/test-utils/start-stub-github-releases';
import { linkCommands } from '@zgeoff/testing/bin';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-install-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const bin = join(directory, 'bin');

  mkdirSync(bin);

  return { directoryPath: directory, bin };
}

test('it installs the latest release after checking its checksum and provenance', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });

  const gh = createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      'impz: provenance verified',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  });

  expect(releases.requests).toStrictEqual([
    '/latest',
    '/tag/v1.2.3',
    '/download/v1.2.3/SHA256SUMS',
    '/download/v1.2.3/impz-linux-x64',
  ]);

  expect(gh.readCalls()).toStrictEqual([
    'auth token --hostname github.com',
    expect.stringMatching(
      /^attestation verify \S+\/impz-linux-x64 -R zgeoff\/impz --signer-repo zgeoff\/impz --source-ref refs\/heads\/main$/u,
    ),
  ]);

  expect(readFileSync(join(ctx.directoryPath, 'install', 'impz'), 'utf8')).toBe(binary);
});

test('it installs the latest release when a mirror redirects to its /tag/ page', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    mirrorRedirect: true,
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });

  const gh = createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      'impz: provenance verified',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  });

  expect(releases.requests).toStrictEqual([
    '/latest',
    '/tag/v1.2.3',
    '/download/v1.2.3/SHA256SUMS',
    '/download/v1.2.3/impz-linux-x64',
  ]);

  expect(gh.readCalls()).toStrictEqual([
    'auth token --hostname github.com',
    expect.stringMatching(
      /^attestation verify \S+\/impz-linux-x64 -R zgeoff\/impz --signer-repo zgeoff\/impz --source-ref refs\/heads\/main$/u,
    ),
  ]);

  expect(readFileSync(join(ctx.directoryPath, 'install', 'impz'), 'utf8')).toBe(binary);
});

test('it installs the latest release when a mirror answers its tag page with 204', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    mirrorRedirect: true,
    emptyTagPage: true,
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      'impz: provenance verified',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  });
});

test('it installs the release IMP_INSTALL_VERSION names without asking for the latest', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.0.0\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.0.0/impz-linux-x64': binary,
      'v1.0.0/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
      IMP_INSTALL_VERSION: '1.0.0',
    })
    .nothrow()
    .quiet();

  expect({ stdout: result.stdout.toString(), exitCode: result.exitCode }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.0.0',
      'impz: provenance verified',
      `impz: installed 1.0.0 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    exitCode: 0,
  });

  expect(releases.requests).toStrictEqual([
    '/download/v1.0.0/SHA256SUMS',
    '/download/v1.0.0/impz-linux-x64',
  ]);
});

test('it installs the latest release when each request is rate-limited once', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
    pathsToRateLimitOnce: [
      '/latest',
      '/download/v1.2.3/SHA256SUMS',
      '/download/v1.2.3/impz-linux-x64',
    ],
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      'impz: provenance verified',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    stderr: expect.stringMatching(
      /^(?:curl: \(22\) The requested URL returned error: 429[^\n]*\n)*$/u,
    ),
    exitCode: 0,
  });
});

test('it gives up at once when a rate limit asks it to wait longer than a minute', async () => {
  const ctx = setupTest();

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: { 'v1.0.0/SHA256SUMS': 'the sums\n' },
    pathsToRateLimitOnce: ['/download/v1.0.0/SHA256SUMS'],
    retryAfterSeconds: 86_400,
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
      IMP_INSTALL_VERSION: '1.0.0',
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(
      /^(?:curl: \(22\) The requested URL returned error: 429[^\n]*\n)*impz: release v1\.0\.0 has no SHA256SUMS yet;/u,
    ),
    exitCode: 1,
  });
});

test('it checks a release from 9.0.0 on against the shared release workflow', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 9.0.0-rc.1\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v9.0.0-rc.1/impz-linux-x64': binary,
      'v9.0.0-rc.1/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });

  const gh = createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
      IMP_INSTALL_VERSION: '9.0.0-rc.1',
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(gh.readCalls()).toStrictEqual([
    'auth token --hostname github.com',
    expect.stringMatching(
      /^attestation verify \S+\/impz-linux-x64 -R zgeoff\/impz --signer-workflow zgeoff\/tools\/\.github\/workflows\/release-assets\.yml$/u,
    ),
  ]);
});

test('it installs the release a v-prefixed IMP_INSTALL_VERSION names', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.0.0\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.0.0/impz-linux-x64': binary,
      'v1.0.0/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
      IMP_INSTALL_VERSION: 'v1.0.0',
    })
    .nothrow()
    .quiet();

  expect({ stdout: result.stdout.toString(), exitCode: result.exitCode }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.0.0',
      'impz: provenance verified',
      `impz: installed 1.0.0 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    exitCode: 0,
  });

  expect(releases.requests).toStrictEqual([
    '/download/v1.0.0/SHA256SUMS',
    '/download/v1.0.0/impz-linux-x64',
  ]);
});

test('it installs without a provenance check when gh is not on PATH', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  linkCommands(ctx.bin, [
    'sh',
    'curl',
    'awk',
    'sed',
    'sha256sum',
    'cut',
    'mktemp',
    'rm',
    'mkdir',
    'cp',
    'chmod',
    'mv',
  ]);

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: ctx.bin,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  });
});

test('it checks the binary with shasum when sha256sum is not on PATH', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  linkCommands(ctx.bin, [
    'sh',
    'curl',
    'awk',
    'sed',
    'printf',
    'cut',
    'mktemp',
    'rm',
    'mkdir',
    'cp',
    'chmod',
    'mv',
  ]);

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const shasum = createStubShasum({ bin: ctx.bin });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: ctx.bin,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(shasum.readCalls()).toStrictEqual([
    expect.stringMatching(/^-a 256 \S+\/impz-linux-x64$/u),
  ]);

  expect(readFileSync(join(ctx.directoryPath, 'install', 'impz'), 'utf8')).toBe(binary);
});

test('it leaves out the PATH hint when the install dir is already on PATH', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${join(ctx.directoryPath, 'install')}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({ stdout: result.stdout.toString(), exitCode: result.exitCode }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      'impz: provenance verified',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      '',
    ].join('\n'),
    exitCode: 0,
  });
});

test('it names an imp binary from before the rename and leaves it in place', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });
  mkdirSync(join(ctx.directoryPath, 'install'));
  writeFileSync(join(ctx.directoryPath, 'install', 'imp'), '#!/bin/sh\necho 1.6.0\n');

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${join(ctx.directoryPath, 'install')}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({ stdout: result.stdout.toString(), exitCode: result.exitCode }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      'impz: provenance verified',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      `impz: ${ctx.directoryPath}/install/imp is the CLI from before its rename to impz; remove it once nothing calls it`,
      '',
    ].join('\n'),
    exitCode: 0,
  });

  expect(readFileSync(join(ctx.directoryPath, 'install', 'imp'), 'utf8')).toBe(
    '#!/bin/sh\necho 1.6.0\n',
  );
});

test('it installs a release from before the rename as imp, with provenance from the old repository', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.6.0\n';

  const releases = startStubGithubReleases({
    latest: 'v2.0.0',
    assets: {
      'v1.6.0/imp-linux-x64': binary,
      'v1.6.0/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  imp-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });

  const gh = createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${join(ctx.directoryPath, 'install')}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
      IMP_INSTALL_VERSION: '1.6.0',
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: [
      'impz: downloading imp-linux-x64 v1.6.0',
      'impz: provenance verified',
      `impz: installed 1.6.0 to ${ctx.directoryPath}/install/imp`,
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  });

  expect(releases.requests).toStrictEqual([
    '/download/v1.6.0/SHA256SUMS',
    '/download/v1.6.0/imp-linux-x64',
  ]);

  expect(gh.readCalls()).toStrictEqual([
    'auth token --hostname github.com',
    expect.stringMatching(
      /^attestation verify \S+\/imp-linux-x64 -R zgeoff\/imp --signer-repo zgeoff\/imp --source-ref refs\/heads\/main$/u,
    ),
  ]);

  expect(readdirSync(join(ctx.directoryPath, 'install'))).toStrictEqual(['imp']);
});

test('it installs the latest release when it is from before the rename', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.6.0\n';

  const releases = startStubGithubReleases({
    latest: 'v1.6.0',
    assets: {
      'v1.6.0/imp-linux-x64': binary,
      'v1.6.0/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  imp-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${join(ctx.directoryPath, 'install')}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({ stdout: result.stdout.toString(), exitCode: result.exitCode }).toStrictEqual({
    stdout: [
      'impz: downloading imp-linux-x64 v1.6.0',
      'impz: provenance verified',
      `impz: installed 1.6.0 to ${ctx.directoryPath}/install/imp`,
      '',
    ].join('\n'),
    exitCode: 0,
  });
});

test('it installs the binary for the platform uname names', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-darwin-arm64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-darwin-arm64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Darwin', machine: 'aarch64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(ctx.directoryPath, 'install', 'impz'), 'utf8')).toBe(binary);
});

test('it installs nothing when the binary does not match SHA256SUMS', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update('other').digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: 'impz: downloading impz-linux-x64 v1.2.3\n',
    stderr: 'impz: impz-linux-x64 does not match SHA256SUMS for v1.2.3; nothing installed\n',
    exitCode: 1,
  });

  expect(existsSync(join(ctx.directoryPath, 'install', 'impz'))).toBeFalse();
});

test('it installs nothing when SHA256SUMS lists no binary for the platform', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-darwin-arm64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: '',
    stderr: 'impz: SHA256SUMS for v1.2.3 lists no impz-linux-x64\n',
    exitCode: 1,
  });

  expect(existsSync(join(ctx.directoryPath, 'install', 'impz'))).toBeFalse();
});

test('it installs nothing when the provenance check fails', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: false });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: 'impz: downloading impz-linux-x64 v1.2.3\n',
    stderr:
      'impz: could not verify provenance of impz-linux-x64 from zgeoff/impz; nothing installed\n',
    exitCode: 1,
  });

  expect(existsSync(join(ctx.directoryPath, 'install', 'impz'))).toBeFalse();
});

test('it skips the provenance check when gh is not logged in', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });

  const gh = createStubGhAttestation({ bin: ctx.bin, loggedIn: false, verifies: false });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: [
      'impz: downloading impz-linux-x64 v1.2.3',
      'impz: gh is not logged in; skipped the provenance check',
      `impz: installed 1.2.3 to ${ctx.directoryPath}/install/impz`,
      `impz: add ${ctx.directoryPath}/install to your PATH`,
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  });

  expect(gh.readCalls()).toStrictEqual(['auth token --hostname github.com']);
});

test('it fails the install when the binary does not run', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\nexit 1\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: {
      'v1.2.3/impz-linux-x64': binary,
      'v1.2.3/SHA256SUMS': `${new Bun.CryptoHasher('sha256').update(binary).digest('hex')}  impz-linux-x64\n`,
    },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: 'impz: downloading impz-linux-x64 v1.2.3\nimpz: provenance verified\n',
    stderr: '',
    exitCode: 1,
  });
});

test('it fails when the repo has no release', async () => {
  const ctx = setupTest();
  const releases = startStubGithubReleases({ latest: null, assets: {} });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: '',
    stderr: `impz: no release found at ${releases.url} (got '${releases.url}')\n`,
    exitCode: 1,
  });
});

test('it fails when the releases page does not answer', async () => {
  const ctx = setupTest();

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  // nothing listens on port 1
  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: 'http://127.0.0.1:1',
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: '',
    stderr: expect.toEndWith('impz: cannot reach http://127.0.0.1:1/latest\n'),
    exitCode: 1,
  });
});

test('it fails when the release has no binary to download', async () => {
  const ctx = setupTest();

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: { 'v1.2.3/SHA256SUMS': `${'0'.repeat(64)}  impz-linux-x64\n` },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: 'impz: downloading impz-linux-x64 v1.2.3\n',
    stderr: expect.toEndWith('impz: cannot download impz-linux-x64 v1.2.3\n'),
    exitCode: 1,
  });
});

test('it fails when the release has no SHA256SUMS to download', async () => {
  const ctx = setupTest();
  const binary = '#!/bin/sh\necho 1.2.3\n';

  const releases = startStubGithubReleases({
    latest: 'v1.2.3',
    assets: { 'v1.2.3/impz-linux-x64': binary },
  });

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: releases.url,
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({
    stdout: '',
    stderr: expect.toEndWith(
      'impz: release v1.2.3 has no SHA256SUMS yet; install a named version with IMP_INSTALL_VERSION, or try again after the next release\n',
    ),
    exitCode: 1,
  });
});

test('it fails on a system it has no binary for', async () => {
  const ctx = setupTest();

  createStubUname({ bin: ctx.bin, system: 'FreeBSD', machine: 'x86_64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: 'http://127.0.0.1:1',
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({ stdout: '', stderr: 'impz: no binary for FreeBSD\n', exitCode: 1 });
});

test('it fails on a machine it has no binary for', async () => {
  const ctx = setupTest();

  createStubUname({ bin: ctx.bin, system: 'Linux', machine: 'riscv64' });
  createStubGhAttestation({ bin: ctx.bin, loggedIn: true, verifies: true });

  const result = await $`sh ${join(import.meta.dir, 'install.sh')}`
    .env({
      PATH: `${ctx.bin}:${process.env['PATH'] ?? ''}`,
      HOME: ctx.directoryPath,
      IMP_RELEASES_URL: 'http://127.0.0.1:1',
      IMP_INSTALL_DIR: join(ctx.directoryPath, 'install'),
    })
    .nothrow()
    .quiet();

  expect({
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  }).toStrictEqual({ stdout: '', stderr: 'impz: no binary for riscv64\n', exitCode: 1 });
});
