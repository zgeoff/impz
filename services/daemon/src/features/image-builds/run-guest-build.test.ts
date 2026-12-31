import { expect, test } from 'bun:test';
import { runGuestBuild } from './run-guest-build';
import type { GuestExec } from './types';

function setupTest() {
  const calls: { argv: readonly string[]; stdinPath: string | undefined; signal: AbortSignal }[] =
    [];

  const lines: string[] = [];
  const steps: string[] = [];

  return {
    calls,
    lines,
    steps,
    output: {
      emitLog: (line: string) => {
        lines.push(line);
      },
      setStep: (step: string) => {
        steps.push(step);
      },
    },

    // a helper whose docker writes that to stderr, and ends with that exit code
    createExec:
      (stderr: string, exitCode: number): GuestExec =>
      (argv, options) => {
        calls.push({ argv, stdinPath: options.stdinPath, signal: options.signal });
        options.onStderr?.(new TextEncoder().encode(stderr));

        return Promise.resolve({ exitCode, stdout: '', stderr: '' });
      },
  };
}

test('it builds the tar with the pinned frontend, its tag and its Dockerfile, on its signal', async () => {
  const ctx = setupTest();

  const signal = new AbortController().signal;

  const failure = await runGuestBuild(ctx.createExec('', 0), {
    tarPath: '/uploads/context.tar',
    dockerfile: 'sub/Dockerfile',
    tag: 'imp-build:latest',
    signal,
    output: ctx.output,
  });

  expect(failure).toBeNull();

  expect(ctx.calls).toStrictEqual([
    {
      argv: [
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
      stdinPath: '/uploads/context.tar',
      signal,
    },
  ]);
});

test('it sends each line of the plain progress and its step to the output', async () => {
  const ctx = setupTest();

  const exec = ctx.createExec(
    '#4 [2/2] RUN make all\n#4 0.301 cc -o widget main.c\n#4 DONE 0.5s\n',
    0,
  );

  await runGuestBuild(exec, {
    tarPath: '/uploads/context.tar',
    dockerfile: 'Dockerfile',
    tag: 'imp-build:latest',
    signal: new AbortController().signal,
    output: ctx.output,
  });

  expect(ctx.lines).toStrictEqual([
    '#4 [2/2] RUN make all',
    '#4 0.301 cc -o widget main.c',
    '#4 DONE 0.5s',
  ]);

  expect(ctx.steps).toStrictEqual(['[2/2] RUN make all']);
});

test('it answers a failed build with its step, its exit code and its last lines', async () => {
  const ctx = setupTest();

  const exec = ctx.createExec(
    '#5 [2/2] RUN make all\n#5 0.2 no rule to make target\n#5 ERROR: process "/bin/sh -c make all" did not complete successfully: exit code: 2',
    1,
  );

  const failure = await runGuestBuild(exec, {
    tarPath: '/uploads/context.tar',
    dockerfile: 'Dockerfile',
    tag: 'imp-build:latest',
    signal: new AbortController().signal,
    output: ctx.output,
  });

  expect(failure).toStrictEqual({
    message:
      'docker build failed at [2/2] RUN make all, with exit code 2:\n#5 [2/2] RUN make all\n#5 0.2 no rule to make target\n#5 ERROR: process "/bin/sh -c make all" did not complete successfully: exit code: 2',
    failure: {
      step: '[2/2] RUN make all',
      exitCode: 2,
      lines: [
        '#5 [2/2] RUN make all',
        '#5 0.2 no rule to make target',
        '#5 ERROR: process "/bin/sh -c make all" did not complete successfully: exit code: 2',
      ],
    },
  });
});

test('it answers a build whose helper died with the step that ran and the lines until then', async () => {
  const ctx = setupTest();

  const failure = await runGuestBuild(
    (_argv, options) => {
      options.onStderr?.(new TextEncoder().encode('#5 [2/2] RUN make all\n#5 0.2 cc main.c'));

      return Promise.reject(new Error("the builder's agent closed the exec before its exit"));
    },
    {
      tarPath: '/uploads/context.tar',
      dockerfile: 'Dockerfile',
      tag: 'imp-build:latest',
      signal: new AbortController().signal,
      output: ctx.output,
    },
  );

  expect(failure).toStrictEqual({
    message:
      "the builder's agent closed the exec before its exit\ndocker build failed at [2/2] RUN make all:\n#5 [2/2] RUN make all\n#5 0.2 cc main.c",
    failure: {
      step: '[2/2] RUN make all',
      exitCode: null,
      lines: ['#5 [2/2] RUN make all', '#5 0.2 cc main.c'],
    },
  });
});

test('it ends in the reason of its signal when the client leaves', async () => {
  const ctx = setupTest();

  const client = new AbortController();

  const building = runGuestBuild(
    () => {
      client.abort(new Error('the client left'));

      return Promise.reject(new Error("the builder's agent closed the exec before its exit"));
    },
    {
      tarPath: '/uploads/context.tar',
      dockerfile: 'Dockerfile',
      tag: 'imp-build:latest',
      signal: client.signal,
      output: ctx.output,
    },
  );

  await expect(building).rejects.toThrowWithMessage(Error, 'the client left');
});
