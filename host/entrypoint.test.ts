import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubShellScript } from '@impz/scripts/test-utils/create-stub-shell-script';
import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { waitFor } from '@zgeoff/testing';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

interface StubImpdOptions {
  // the lines impd --network-env prints
  readonly networkEnv: readonly string[];

  // variables each run records with its call, when set
  readonly recordEnv?: readonly string[];

  // the codes the first runs exit with, in order, before a run takes lastRun
  readonly exitCodes?: readonly number[];

  // stop-entrypoint sends SIGTERM to the entrypoint, the parent of the stand-in; wait-for-term
  // runs until a SIGTERM reaches it, then notes it and exits 0
  readonly lastRun?: 'stop-entrypoint' | 'wait-for-term';
}

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-entrypoint-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  // The kit's stand-in for impd. The script runs under the stand-in's own process, so its parent is
  // that process, and the entrypoint is the parent of that.
  const createStubImpd = (options: Readonly<StubImpdOptions>) => {
    const runs = formatShellWord(join(directory, 'impd-runs'));
    const running = join(directory, 'impd-running');
    const terminated = join(directory, 'impd-terminated');
    const exitCodes = (options.exitCodes ?? []).join(' ');

    // bash runs a trap only once a foreground command ends, but a trapped signal ends the wait
    // builtin at once; the sleep bounds a stub that misses its signal, and holds none of its pipes
    const lastRun =
      (options.lastRun ?? 'stop-entrypoint') === 'stop-entrypoint'
        ? `kill -TERM "$(sed -n 's/^PPid:\\t//p' "/proc/$PPID/status")"`
        : `trap 'kill "$sleeper" 2>/dev/null; touch ${formatShellWord(terminated)}; exit 0' TERM
command -p sleep 30 </dev/null >/dev/null 2>&1 &
sleeper=$!
touch ${formatShellWord(running)}
wait "$sleeper"`;

    createStubBin(directory, 'impd', {
      recordEnv: options.recordEnv ?? [],
      script: `#!/bin/bash
if [ "$1" = --network-env ]; then
  printf '%s\\n' ${options.networkEnv.map((line) => formatShellWord(line)).join(' ')}
  exit 0
fi
run=$(command -p cat ${runs} 2>/dev/null || echo 0)
echo $((run + 1)) >${runs}
exit_codes=(${exitCodes})
if [ "$run" -lt "\${#exit_codes[@]}" ]; then exit "\${exit_codes[$run]}"; fi
${lastRun}
`,
    });

    return {
      probeRunning: () => existsSync(running),
      probeTerminated: () => existsSync(terminated),
    };
  };

  return {
    directoryPath: directory,
    script: new URL('entrypoint.sh', import.meta.url).pathname,
    createStubImpd,
  };
}

test('it refuses a newer database before probing an already mounted XFS data directory', () => {
  const ctx = setupTest();
  const dataDir = join(ctx.directoryPath, 'data');
  const scripts = join(ctx.directoryPath, 'scripts');

  mkdirSync(join(dataDir, 'db'), { recursive: true });
  mkdirSync(scripts);

  symlinkSync(
    new URL('scripts/setup-storage.sh', import.meta.url).pathname,
    join(scripts, 'setup-storage.sh'),
  );

  createStubShellScript(scripts, 'setup-cgroups');
  createStubShellScript(scripts, 'setup-net');
  createStubShellScript(scripts, 'tailscale-up');
  createStubBin(ctx.directoryPath, 'mountpoint');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'mktemp', { script: '#!/bin/bash\nexit 99' });

  {
    using db = new Database(join(dataDir, 'db', 'imp.sqlite'));

    db.run(
      "CREATE TABLE kysely_migration (name TEXT, timestamp TEXT); INSERT INTO kysely_migration VALUES ('999_future', '2030-01-01')",
    );
  }

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: scripts,
      IMP_DAEMON: new URL('../services/daemon/src/main.ts', import.meta.url).pathname,
      IMP_DATA_DIR: dataDir,
      IMP_STORAGE_ROOT: dataDir,
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('999_future, newer than this impd');
  expect(readStubCalls(ctx.directoryPath).map((call) => call.name)).not.toContain('mktemp');
});

test('it runs the repo impd source under bun when IMP_DAEMON is unset', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'bun', { script: '#!/bin/bash\nexit 1' });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: { PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`, IMP_LIB: ctx.directoryPath },
  });

  expect(result.exitCode).toBe(1);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'bun /src/services/daemon/src/main.ts --network-env\n',
  );
});

test('it runs a .ts IMP_DAEMON under bun', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'bun', { script: '#!/bin/bash\nexit 1' });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: '/opt/impd/main.ts',
    },
  });

  expect(result.exitCode).toBe(1);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe(
    'bun /opt/impd/main.ts --network-env\n',
  );
});

test('it stops the container with impd’s exit code when the compiled impd refuses a setting', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'bun');
  createStubShellScript(ctx.directoryPath, 'setup-cgroups');

  createStubBin(ctx.directoryPath, 'impd', {
    script: "#!/bin/bash\necho 'impd: IMP_SUBNET is not a CIDR' >&2; exit 3",
  });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 3,
    stdout: '',
    stderr: 'impd: IMP_SUBNET is not a CIDR\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('impd --network-env\n');
});

test('it exports impd’s network settings, runs each setup script in order, then impd', () => {
  const ctx = setupTest();

  createStubShellScript(ctx.directoryPath, 'setup-cgroups');
  createStubShellScript(ctx.directoryPath, 'setup-storage');

  createStubShellScript(ctx.directoryPath, 'setup-net', {
    recordEnv: ['IMP_SUBNET', 'IMP_BROKER_PORT', 'IMP_HOST_TCP_PORTS'],
  });

  createStubShellScript(ctx.directoryPath, 'tailscale-up');

  ctx.createStubImpd({
    networkEnv: ['IMP_SUBNET=10.66.0.0/16', 'IMP_BROKER_PORT=7081', 'IMP_HOST_TCP_PORTS=9418,9419'],
    recordEnv: ['IMP_TAILSCALE_NODE'],
  });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
      IMP_TAILSCALE_SOCKET: join(ctx.directoryPath, 'tailscaled.sock'),
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    'impd --network-env',
    `setup-storage ${ctx.directoryPath}/impd --network-env --check-database`,
    'setup-cgroups ',
    'setup-net ',
    '  IMP_SUBNET=10.66.0.0/16 IMP_BROKER_PORT=7081 IMP_HOST_TCP_PORTS=9418,9419',
    'tailscale-up ',
    'impd ',
    '',
  ]);
});

test('it stops the container before impd when a setup script fails', () => {
  const ctx = setupTest();

  createStubShellScript(ctx.directoryPath, 'setup-cgroups');

  createStubShellScript(ctx.directoryPath, 'setup-storage', {
    script: "#!/bin/bash\necho 'setup-storage: no mount' >&2; exit 1",
  });

  createStubShellScript(ctx.directoryPath, 'setup-net');
  createStubShellScript(ctx.directoryPath, 'tailscale-up');

  ctx.createStubImpd({ networkEnv: ['IMP_SUBNET=10.66.0.0/16'] });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 1, stdout: '', stderr: 'setup-storage: no mount\n' });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    'impd --network-env',
    `setup-storage ${ctx.directoryPath}/impd --network-env --check-database`,
    '',
  ]);
});

test('it starts impd without the tailnet when tailscale-up fails', () => {
  const ctx = setupTest();

  createStubShellScript(ctx.directoryPath, 'setup-cgroups');
  createStubShellScript(ctx.directoryPath, 'setup-storage');
  createStubShellScript(ctx.directoryPath, 'setup-net');
  createStubShellScript(ctx.directoryPath, 'tailscale-up', { script: '#!/bin/bash\nexit 1' });

  ctx.createStubImpd({
    networkEnv: ['IMP_SUBNET=10.66.0.0/16'],
    recordEnv: ['IMP_TAILSCALE_NODE'],
  });

  // a socket left from an earlier run must not mark the node as up
  const listener = Bun.listen({
    unix: join(ctx.directoryPath, 'tailscaled.sock'),
    socket: { data: () => {} },
  });

  onTestFinished(() => {
    listener.stop(true);
  });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
      IMP_TAILSCALE_SOCKET: join(ctx.directoryPath, 'tailscaled.sock'),
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    stdout: '',
    stderr: 'entrypoint: tailscale-up failed; continuing without the tailnet\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toEndWith('impd \n');
});

test('it tells impd it is on the tailnet when tailscale-up leaves a tailscaled socket', () => {
  const ctx = setupTest();

  createStubShellScript(ctx.directoryPath, 'setup-cgroups');
  createStubShellScript(ctx.directoryPath, 'setup-storage');
  createStubShellScript(ctx.directoryPath, 'setup-net');
  createStubShellScript(ctx.directoryPath, 'tailscale-up');

  ctx.createStubImpd({
    networkEnv: ['IMP_SUBNET=10.66.0.0/16'],
    recordEnv: ['IMP_TAILSCALE_NODE'],
  });

  const listener = Bun.listen({
    unix: join(ctx.directoryPath, 'tailscaled.sock'),
    socket: { data: () => {} },
  });

  onTestFinished(() => {
    listener.stop(true);
  });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
      IMP_TAILSCALE_SOCKET: join(ctx.directoryPath, 'tailscaled.sock'),
    },
  });

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toEndWith(
    'impd \n  IMP_TAILSCALE_NODE=1\n',
  );
});

test('it restarts impd a second after it exits on its own', () => {
  const ctx = setupTest();

  createStubShellScript(ctx.directoryPath, 'setup-cgroups');
  createStubShellScript(ctx.directoryPath, 'setup-storage');
  createStubShellScript(ctx.directoryPath, 'setup-net');
  createStubShellScript(ctx.directoryPath, 'tailscale-up');
  createStubBin(ctx.directoryPath, 'sleep');

  ctx.createStubImpd({ networkEnv: ['IMP_SUBNET=10.66.0.0/16'], exitCodes: [7] });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    stdout: '',
    stderr: 'entrypoint: impd exited with 7; restarting in 1s\n',
  });

  const calls = readStubCalls(ctx.directoryPath).map((call) => ({
    name: call.name,
    argv: call.argv,
  }));

  expect(calls.slice(-3)).toStrictEqual([
    { name: 'impd', argv: [] },
    { name: 'sleep', argv: ['1'] },
    { name: 'impd', argv: [] },
  ]);
});

test('it stops the running impd and exits 0 on SIGTERM', async () => {
  const ctx = setupTest();

  createStubShellScript(ctx.directoryPath, 'setup-cgroups');
  createStubShellScript(ctx.directoryPath, 'setup-storage');
  createStubShellScript(ctx.directoryPath, 'setup-net');
  createStubShellScript(ctx.directoryPath, 'tailscale-up');

  const impd = ctx.createStubImpd({
    networkEnv: ['IMP_SUBNET=10.66.0.0/16'],
    lastRun: 'wait-for-term',
  });

  const entrypoint = Bun.spawn(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });

  onTestFinished(() => {
    entrypoint.kill('SIGKILL');
  });

  await waitFor(() => {
    expect(impd.probeRunning()).toBeTrue();
  });

  entrypoint.kill('SIGTERM');

  const exitCode = await entrypoint.exited;

  const stderr = await new Response(entrypoint.stderr).text();

  expect(exitCode).toBe(0);
  expect(stderr).toBe('');
  expect(impd.probeTerminated()).toBeTrue();
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toEndWith('impd \n');
});

test('it exports the lines of IMP_ENV_FILE over the image’s env before it picks impd', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'impd', {
    script: "#!/bin/bash\necho 'impd: stop here' >&2; exit 3",
  });

  symlinkSync(
    new URL('scripts/load-env-file.sh', import.meta.url).pathname,
    join(ctx.directoryPath, 'load-env-file.sh'),
  );

  writeFileSync(join(ctx.directoryPath, 'env'), `IMP_DAEMON=${join(ctx.directoryPath, 'impd')}\n`);

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: '/usr/local/bin/impd',
      IMP_ENV_FILE: join(ctx.directoryPath, 'env'),
    },
  });

  expect(result.exitCode).toBe(3);
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('impd --network-env\n');
});

test('it stops the container before impd when IMP_ENV_FILE is missing', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'impd');

  symlinkSync(
    new URL('scripts/load-env-file.sh', import.meta.url).pathname,
    join(ctx.directoryPath, 'load-env-file.sh'),
  );

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_LIB: ctx.directoryPath,
      IMP_DAEMON: join(ctx.directoryPath, 'impd'),
      IMP_ENV_FILE: join(ctx.directoryPath, 'none'),
    },
  });

  expect(result.exitCode).toBe(1);
  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});
