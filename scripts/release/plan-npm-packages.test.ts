import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { $ } from 'bun';
import { buildStubNpmView } from '../src/test-utils/build-stub-npm-view';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-plan-npm-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  writeFileSync(join(directory, 'outputs'), '');
  mkdirSync(join(directory, 'tree'));

  return {
    directoryPath: directory,
    tree: join(directory, 'tree'),
    outputs: join(directory, 'outputs'),
    scriptPath: join(import.meta.dir, 'plan-npm-packages.ts'),
  };
}

test('it plans both packages of the newest release under latest', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', {
    script: '#!/bin/bash\necho "npm error code E404" >&2\nexit 1',
  });

  mkdirSync(join(ctx.tree, 'packages', 'testing'), { recursive: true });
  writeFileSync(join(ctx.tree, 'packages', 'testing', 'package.json'), '{}\n');

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.1',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'true',
      PULUMI_ENABLED: 'false',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=true\ntesting=true\npulumi=false\ndist_tag=latest\npublish=true\n',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'npm view @impz/client@2.0.1 version\nnpm view @impz/testing@2.0.1 version\n',
  );
});

test('it plans a republish of an older release under previous', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', { script: '#!/bin/bash\nexit 1' });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.0',
      IS_NEWEST: 'false',
      TESTING_ENABLED: 'false',
      PULUMI_ENABLED: 'false',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=true\ntesting=false\npulumi=false\ndist_tag=previous\npublish=true\n',
  );
});

test('it plans the client alone for a tag with no packages/testing', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', { script: '#!/bin/bash\nexit 1' });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '1.6.0',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'true',
      PULUMI_ENABLED: 'false',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=true\ntesting=false\npulumi=false\ndist_tag=latest\npublish=true\n',
  );

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'npm view @impz/client@1.6.0 version\n',
  );
});

test('it skips a package whose version is on npm already', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', {
    script: buildStubNpmView(['@impz/client@2.0.1']),
  });

  mkdirSync(join(ctx.tree, 'packages', 'testing'), { recursive: true });
  writeFileSync(join(ctx.tree, 'packages', 'testing', 'package.json'), '{}\n');

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.1',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'true',
      PULUMI_ENABLED: 'false',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '@impz/client@2.0.1 is on npm already\n',
  });

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=false\ntesting=true\npulumi=false\ndist_tag=latest\npublish=true\n',
  );
});

test('it publishes nothing when every planned version is on npm already', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', { script: '#!/bin/bash\necho 2.0.1' });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.1',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'false',
      PULUMI_ENABLED: 'false',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=false\ntesting=false\npulumi=false\npublish=false\n',
  );
});

test('it plans the pulumi package when it is enabled and not on npm yet', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', {
    script: buildStubNpmView(['@impz/client@2.0.1']),
  });

  mkdirSync(join(ctx.tree, 'packages', 'pulumi'), { recursive: true });
  writeFileSync(join(ctx.tree, 'packages', 'pulumi', 'package.json'), '{}\n');
  mkdirSync(join(ctx.tree, 'scripts', 'release'), { recursive: true });
  writeFileSync(join(ctx.tree, 'scripts', 'release', 'pack-pulumi.sh'), '');
  writeFileSync(join(ctx.tree, 'scripts', 'release', 'check-pulumi-package.sh'), '');

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.1',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'false',
      PULUMI_ENABLED: 'true',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=false\ntesting=false\npulumi=true\ndist_tag=latest\npublish=true\n',
  );
});

test('it plans no pulumi package for a tag that has none', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', {
    script: '#!/bin/bash\necho "npm error code E404" >&2\nexit 1',
  });

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.1',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'false',
      PULUMI_ENABLED: 'true',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=true\ntesting=false\npulumi=false\ndist_tag=latest\npublish=true\n',
  );
});

test('it plans no pulumi package while its publish variable is off', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', { script: buildStubNpmView(['@impz/client@2.0.1']) });
  mkdirSync(join(ctx.tree, 'packages', 'pulumi'), { recursive: true });
  writeFileSync(join(ctx.tree, 'packages', 'pulumi', 'package.json'), '{}\n');
  mkdirSync(join(ctx.tree, 'scripts', 'release'), { recursive: true });
  writeFileSync(join(ctx.tree, 'scripts', 'release', 'pack-pulumi.sh'), '');
  writeFileSync(join(ctx.tree, 'scripts', 'release', 'check-pulumi-package.sh'), '');

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.1',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'false',
      PULUMI_ENABLED: 'false',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=false\ntesting=false\npulumi=false\npublish=false\n',
  );
});

test('it plans no pulumi package whose version is on npm already', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', {
    script: buildStubNpmView(['@impz/client@2.0.1', '@impz/pulumi@2.0.1']),
  });

  mkdirSync(join(ctx.tree, 'packages', 'pulumi'), { recursive: true });
  writeFileSync(join(ctx.tree, 'packages', 'pulumi', 'package.json'), '{}\n');
  mkdirSync(join(ctx.tree, 'scripts', 'release'), { recursive: true });
  writeFileSync(join(ctx.tree, 'scripts', 'release', 'pack-pulumi.sh'), '');
  writeFileSync(join(ctx.tree, 'scripts', 'release', 'check-pulumi-package.sh'), '');

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '2.0.1',
      IS_NEWEST: 'true',
      TESTING_ENABLED: 'false',
      PULUMI_ENABLED: 'true',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=false\ntesting=false\npulumi=false\npublish=false\n',
  );
});

test('it plans no pulumi package for a tag that holds the package without its scripts', async () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'npm', { script: '#!/bin/bash\nexit 1' });
  mkdirSync(join(ctx.tree, 'packages', 'pulumi'), { recursive: true });
  writeFileSync(join(ctx.tree, 'packages', 'pulumi', 'package.json'), '{}\n');

  const result = await $`bun ${ctx.scriptPath}`
    .env({
      ...process.env,
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      VERSION: '8.12.0',
      IS_NEWEST: 'false',
      TESTING_ENABLED: 'false',
      PULUMI_ENABLED: 'true',
      GITHUB_WORKSPACE: ctx.tree,
      GITHUB_OUTPUT: ctx.outputs,
    })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'client=true\ntesting=false\npulumi=false\ndist_tag=previous\npublish=true\n',
  );
});
