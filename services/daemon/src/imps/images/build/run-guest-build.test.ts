import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listLocalEntries } from '@impz/local-tar';
import { buildStubGuest } from '@impz/testing/stand-in/images/build-stub-guest';
import { createGuestExec } from '../../../services/images/builders/create-guest-exec';
import { DockerBuildError } from './docker-build-error';
import { runGuestBuild } from './run-guest-build';
import { writeContextTar } from './write-context-tar';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-guest-build-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test('it sends the context to the build as its stdin', async () => {
  const ctx = await setupTest();

  const stdin = Promise.withResolvers<string>();

  const guest = buildStubGuest(async (run) => {
    const bytes = await run.readStdin();

    stdin.resolve(new TextDecoder().decode(bytes));

    return {};
  });

  writeFileSync(join(ctx.directoryPath, 'context.tar'), 'the context');

  await runGuestBuild(createGuestExec(guest.open), {
    tarPath: join(ctx.directoryPath, 'context.tar'),
    dockerfile: 'sub/Dockerfile',
    signal: new AbortController().signal,
  });

  await expect(stdin.promise).resolves.toBe('the context');
});

test('it sends each line of the plain progress and its step to the output', async () => {
  const ctx = await setupTest();

  const lines: string[] = [];
  const steps: string[] = [];

  const guest = buildStubGuest(() => ({
    stderr: '#4 [2/2] RUN make all\n#4 0.301 cc -o widget main.c\n#4 DONE 0.5s\n',
  }));

  writeFileSync(join(ctx.directoryPath, 'context.tar'), 'the context');

  await runGuestBuild(createGuestExec(guest.open), {
    tarPath: join(ctx.directoryPath, 'context.tar'),
    dockerfile: 'Dockerfile',
    signal: new AbortController().signal,
    output: {
      emitLog: (line) => {
        lines.push(line);
      },
      setStep: (step) => {
        steps.push(step);
      },
    },
  });

  expect(lines).toStrictEqual([
    '#4 [2/2] RUN make all',
    '#4 0.301 cc -o widget main.c',
    '#4 DONE 0.5s',
  ]);

  expect(steps).toStrictEqual(['[2/2] RUN make all']);
});

test('it builds with the pinned frontend, the builder tag and the Dockerfile', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({}));
  const context = join(ctx.directoryPath, 'context');

  mkdirSync(join(context, 'sub'), { recursive: true });
  writeFileSync(join(context, 'sub', 'Dockerfile'), 'FROM scratch\n');

  const entries = await listLocalEntries(context);

  await writeContextTar(entries, join(ctx.directoryPath, 'context.tar'));

  await runGuestBuild(createGuestExec(guest.open), {
    tarPath: join(ctx.directoryPath, 'context.tar'),
    dockerfile: 'sub/Dockerfile',
    signal: new AbortController().signal,
  });

  expect(guest.runs.map((run) => run.argv)).toStrictEqual([
    [
      'docker',
      'build',
      '--progress=plain',
      '--build-arg',
      'BUILDKIT_SYNTAX=mirror.gcr.io/docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183',
      '--tag',
      'imp-build:latest',
      '--file',
      'sub/Dockerfile',
      '-',
    ],
  ]);
});

test('it fails a build with the last 8000 characters of its log', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({
    code: 1,
    stderr: `${'early '.repeat(2000)}\n#5 ERROR: process "/bin/sh -c false"`,
  }));

  writeFileSync(join(ctx.directoryPath, 'context.tar'), 'the context');

  await expect(
    runGuestBuild(createGuestExec(guest.open), {
      tarPath: join(ctx.directoryPath, 'context.tar'),
      dockerfile: 'Dockerfile',
      signal: new AbortController().signal,
    }),
  ).rejects.toThrowWithMessage(
    DockerBuildError,
    /^docker build failed:\n[a-z ]{7963}\n#5 ERROR: process "\/bin\/sh -c false"$/v,
  );
});
