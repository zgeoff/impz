import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubSlowCommand } from '@impz/shared/test-utils/create-stub-slow-command';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { REPO_ROOT } from '../instance';
import { stopSuiteGroup } from '../run-suite';

const hasReadableProcfs = (() => {
  try {
    readFileSync('/proc/self/status');
    readFileSync(`/proc/self/task/${String(process.pid)}/children`);

    return true;
  } catch {
    return false;
  }
})();

// Bun runs onTestFinished callbacks first in, first out; the stack closes last in, first out,
// so a harness the test spawns stops before the directory its stand-ins live in goes.
function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = mkdtempSync(join(tmpdir(), 'imp-test-bootstrap-'));

  stack.defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const docker = createStubSlowCommand(directory, 'docker');

  const env = {
    ...process.env,
    PATH: `${docker.bin}:${process.env['PATH'] ?? ''}`,
    TMPDIR: directory,
  };

  const startHarness = (argv: string[]) => {
    const harness = Bun.spawn(argv, { detached: true, env });

    stack.defer(async () => {
      stopSuiteGroup(harness.pid, 'SIGKILL');

      await harness.exited;
    });

    return harness;
  };

  return { directory, docker, startHarness };
}

test.each([
  ['no arguments', [], 'test-bootstrap: give --image REF or --stub\n'],
  [
    '--health with the stub',
    ['--stub', '--health'],
    'test-bootstrap: --health needs a real --image\n',
  ],
  ['an unknown flag', ['--stub', '--foo'], 'test-bootstrap: unknown argument: --foo\n'],
])('it exits 2 through the bash wrapper for %s', (_label, argv, stderr) => {
  const result = Bun.spawnSync(['bash', join(REPO_ROOT, 'scripts', 'test-bootstrap.sh'), ...argv]);

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 2, stdout: '', stderr });
});

test('it prints the usage through the bash wrapper for --help', () => {
  const result = Bun.spawnSync(['bash', join(REPO_ROOT, 'scripts', 'test-bootstrap.sh'), '--help']);

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: expect.toStartWith('Run deploy/bootstrap.sh for real inside a throwaway container'),
  });
});

test('it lets the running command finish on SIGTERM, then runs no other and exits 143', async () => {
  const ctx = setupTest();
  const preload = join(ctx.directory, 'acknowledge-sigterm.ts');
  const acknowledged = join(ctx.directory, 'sigterm-handled');

  // A callback in the next turn acknowledges SIGTERM after the harness listener has run.
  writeFileSync(
    preload,
    `import { writeFileSync } from 'node:fs';
process.once('SIGTERM', () => {
  setImmediate(() => writeFileSync(${JSON.stringify(acknowledged)}, ''));
});
`,
  );

  const harness = ctx.startHarness([
    process.execPath,
    '--preload',
    preload,
    join(import.meta.dir, 'main.ts'),
    '--image',
    'imp-host:dev-test',
  ]);

  await waitFor(() => {
    invariant(readFileSync(ctx.docker.log, 'utf8') !== '', 'docker has not started');
  });

  harness.kill('SIGTERM');

  await waitFor(() => {
    invariant(
      existsSync(acknowledged) || harness.exitCode !== null || harness.signalCode !== null,
      'the harness has neither acknowledged SIGTERM nor exited',
    );
  });

  expect({
    acknowledged: existsSync(acknowledged),
    exitCode: harness.exitCode,
    signalCode: harness.signalCode,
    commands: readFileSync(ctx.docker.log, 'utf8'),
  }).toStrictEqual({
    acknowledged: true,
    exitCode: null,
    signalCode: null,
    commands: 'docker image inspect imp-host:dev-test started\n',
  });

  writeFileSync(ctx.docker.release, '');

  expect({
    exitCode: await harness.exited,
    commands: readFileSync(ctx.docker.log, 'utf8'),
  }).toStrictEqual({
    exitCode: 143,
    commands:
      'docker image inspect imp-host:dev-test started\ndocker image inspect imp-host:dev-test finished\n',
  });
});

test.skipIf(!hasReadableProcfs)('it stops when SIGTERM and command exit race', async () => {
  const ctx = setupTest();

  const harness = ctx.startHarness([
    'bash',
    join(REPO_ROOT, 'scripts', 'test-bootstrap.sh'),
    '--image',
    'imp-host:dev-test',
  ]);

  await waitFor(
    () => {
      invariant(readFileSync(ctx.docker.log, 'utf8') !== '', 'docker has not started');
    },
    { label: 'the first docker call' },
  );

  const harnessPID = String(harness.pid);

  // Bun can resume the shell promise before dispatching a pending signal callback when both are ready.
  harness.kill('SIGSTOP');

  await waitFor(() => {
    const status = readFileSync(`/proc/${harnessPID}/status`, 'utf8');

    invariant(/^State:\s+T\b/mu.test(status), 'the harness has not stopped');
  });

  const dockerPID = readFileSync(`/proc/${harnessPID}/task/${harnessPID}/children`, 'utf8').trim();

  harness.kill('SIGTERM');

  writeFileSync(ctx.docker.release, '');

  await waitFor(() => {
    const status = readFileSync(`/proc/${dockerPID}/status`, 'utf8');

    invariant(/^State:\s+Z\b/mu.test(status), 'docker has not exited');
  });

  harness.kill('SIGCONT');

  expect({
    exitCode: await harness.exited,
    commands: readFileSync(ctx.docker.log, 'utf8'),
  }).toStrictEqual({
    exitCode: 143,
    commands:
      'docker image inspect imp-host:dev-test started\ndocker image inspect imp-host:dev-test finished\n',
  });
});
