import { expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStubBin, runBashScript } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';

function setupTest() {
  const tempDirectory = createTempDir('upgrade-turns-').path;
  const stubDirectory = join(tempDirectory, 'bin');
  const helpers = join(tempDirectory, 'testing/e2e-harness/src/upgrade');

  mkdirSync(helpers, { recursive: true });
  mkdirSync(join(tempDirectory, '.cache/ci'), { recursive: true });
  mkdirSync(join(tempDirectory, 'x86-guest'));
  writeFileSync(join(tempDirectory, 'package.json'), '{"version":"candidate"}');
  writeFileSync(join(helpers, 'read-privileges.ts'), "console.log('stub');");

  symlinkSync(
    join(import.meta.dir, 'src/upgrade/check-turn-log.ts'),
    join(helpers, 'check-turn-log.ts'),
  );

  symlinkSync(
    join(import.meta.dir, 'src/e2e-images.ts'),
    join(tempDirectory, 'testing/e2e-harness/src/e2e-images.ts'),
  );

  mkdirSync(join(tempDirectory, 'scripts/ci'), { recursive: true });
  mkdirSync(join(tempDirectory, 'scripts/release'), { recursive: true });

  writeFileSync(join(tempDirectory, 'scripts/ci/check-kvm.sh'), '#!/bin/bash\nexit 0\n', {
    mode: 0o755,
  });

  writeFileSync(
    join(tempDirectory, 'scripts/release/check-release-image.sh'),
    '#!/bin/bash\nexit 0\n',
    { mode: 0o755 },
  );

  mkdirSync(join(tempDirectory, 'deploy'));

  writeFileSync(
    join(tempDirectory, 'deploy/upgrade.sh'),
    `[ "$#" = 0 ] || exit 2
copy=/var/lib/imp/db-copies/imp-1.sqlite
echo unit > "$IMP_HOST_UNIT_FILE"
echo profile > "$IMP_HOST_SECCOMP_FILE"
podman exec imp-host impz sleep active
systemctl stop imp-host
systemctl restart imp-host
`,
  );

  createStubBin(stubDirectory, 'git', {
    answers: [{ args: ['rev-parse', 'HEAD'], stdout: 'local\n' }],
  });

  createStubBin(stubDirectory, 'mktemp', {
    script: '#!/bin/bash\nmkdir "$TMPDIR/trial"\necho "$TMPDIR/trial"\n',
  });

  createStubBin(stubDirectory, 'mountpoint', { answers: [{ args: ['-q'], exitCode: 1 }] });

  const sudo = createStubBin(stubDirectory, 'sudo');

  createStubBin(stubDirectory, 'truncate');
  createStubBin(stubDirectory, 'sha256sum');
  createStubBin(stubDirectory, 'rm');

  const docker = createStubBin(stubDirectory, 'docker', {
    script: `#!/bin/bash
set -eu
case "$*" in
  'image inspect '*imp-upgrade:*) echo candidate ;;
  'image inspect '*) echo release ;;
  'run '*--version) echo 9.0.0-rc.16 ;;
  'run -d '*) echo "\${!#}" > "$TMPDIR/image" ;;
  'run '*restore-db.sh*) exit 99 ;;
  'inspect '*State.ExitCode*) echo "$STOP_STATUS" ;;
  'inspect '*) cat "$TMPDIR/image" ;;
  'logs --tail '*) ;;
  'logs '*) printf '%s\\n' "$LOG" ;;
  'exec '*" impz images list") echo '[
    {"name":"golden","source":"imp","pinned":false,"aliases":[]},
    {"name":"ubuntu","source":"oci","pinned":false,"aliases":[]},
    {"name":"web","source":"oci","pinned":true,"aliases":["stable"]},
    {"name":"web-again","source":"oci","pinned":false,"aliases":["canary"]}
  ]' ;;
  'exec '*" impz get aliased") echo '{"image":"web"}' ;;
  'exec '*" impz get "*)
    name="\${!#}"
    state=running
    case "$name" in
      memory-copy) state=sleeping ;;
      disk-copy) state="$DISK_STATE" ;;
      *) if [ -e "$TMPDIR/$name" ]; then state=$(cat "$TMPDIR/$name"); fi ;;
    esac
    printf '{"id":"%s","state":"%s"}\\n' "$name" "$state" ;;
  'exec '*" impz sleep "*) echo sleeping > "$TMPDIR/\${!#}" ;;
  'exec '*" impz stop "*) echo stopped > "$TMPDIR/\${!#}" ;;
  'exec '*" impz checkpoints create "*) echo '{"id":"point"}' ;;
  'exec '*" impz checkpoints list "*) echo '[{"id":"point","label":"saved"}]' ;;
  'exec '*" impz checkpoints restore "*) touch "$TMPDIR/restored" ;;
  'exec '*boot_id) echo 1667fa74-198e-4001-a1d6-ff41705b22d0 ;;
  'exec '*" -- cat /dev/shm/fork-marker") echo resident ;;
  'exec '*" -- cat /var/lib/rehearsal-marker")
    case "$5" in
      disk-copy) echo active ;;
      active) if [ -e "$TMPDIR/restored" ]; then echo earlier; else echo active; fi ;;
      *) echo "$5" ;;
    esac ;;
esac
`,
  });

  return {
    docker,
    sudo,
    trial: join(tempDirectory, 'tmp', 'trial'),
    run: (fault: Readonly<Record<string, string>>) =>
      runBashScript({
        script: join(import.meta.dir, 'upgrade.sh'),
        tempDirectory,
        stubDirectory,
        args: [],
        commands: [
          'jq',
          'mkdir',
          'basename',
          'cat',
          'chmod',
          'sed',
          'date',
          'bun',
          'touch',
          'tee',
          'diff',
        ],
        env: {
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          RUNNER_ENVIRONMENT: 'github-hosted',
          GITHUB_REPOSITORY: 'zgeoff/impz',
          GITHUB_SHA: 'local',
          LOG: 'INFO impd.api api on :6060\nINFO impd.stop every imp asleep in 13ms',
          STOP_STATUS: '0',
          DISK_STATE: 'running',
          ...fault,
        },
      }),
  };
}

test('it reads the stopped candidate log and fails the rehearsal on a nested wait', async () => {
  const ctx = setupTest();

  const result = await ctx.run({
    LOG: 'INFO impd.api api on :6060\nWARNING impd.imps nested wait for imp ash while holding elm\nINFO impd.stop every imp asleep in 14ms',
  });

  const commands = ctx.docker.readCalls().map((call) => call.argv.join(' '));

  expect(result).toStrictEqual({
    exitCode: 1,
    stdout: expect.stringContaining('Restore the release image'),
    stderr: expect.stringContaining('nested wait for imp ash while holding elm'),
  });

  expect(
    commands.filter(
      (command) =>
        command.includes('impz fork ') || command.startsWith('stop ') || command === 'logs trial-a',
    ),
  ).toStrictEqual([
    'stop -t 120 trial-a',
    'exec trial-a impz fork active disk-copy',
    'exec trial-a impz fork --memory active memory-copy',
    'stop -t 120 trial-a',
    'logs trial-a',
  ]);
});

test('it refuses a sleeping disk copy before an exec can wake it', async () => {
  const ctx = setupTest();

  const result = await ctx.run({ DISK_STATE: 'sleeping' });

  expect(result).toStrictEqual({
    exitCode: 1,
    stdout: expect.stringContaining('Fork the running guest'),
    stderr: expect.stringContaining('disk-copy'),
  });

  expect(ctx.docker.readCalls().map((call) => call.argv.join(' '))).not.toContain(
    'exec trial-a impz exec disk-copy -- cat /var/lib/rehearsal-marker',
  );
});

test('it refuses a candidate that the container engine killed during shutdown', async () => {
  const ctx = setupTest();

  const result = await ctx.run({ STOP_STATUS: '137' });

  expect(result).toStrictEqual({
    exitCode: 1,
    stdout: expect.stringContaining('Restore the release image'),
    stderr: expect.stringContaining('exit status 137'),
  });
});

test('it keeps each host in the dataset that the run names for it', async () => {
  const ctx = setupTest();

  await ctx.run({
    IMP_STORAGE_BACKEND: 'zfs',
    IMP_ZFS_ROOT: 'first/imp',
    IMP_ZFS_RECEIVER_ROOT: 'second/imp',
    DISK_STATE: 'sleeping',
  });

  const mounts = ctx.sudo.readCalls().filter((call) => call.argv[0] === 'mount');
  const starts = ctx.docker.readCalls().filter((call) => call.argv.includes('-d'));

  expect(mounts.map((call) => call.argv.join(' '))).toStrictEqual([
    `mount -t zfs first/imp ${join(ctx.trial, 'trial-a')}`,
    `mount -t zfs second/imp ${join(ctx.trial, 'trial-b')}`,
  ]);

  expect(
    starts.map((call) => call.argv.filter((argument) => /^IMP_(?:STORAGE|ZFS)_/v.test(argument))),
  ).toStrictEqual([
    ['IMP_STORAGE_BACKEND=zfs', 'IMP_ZFS_ROOT=first/imp', 'IMP_ZFS_ALLOW_UIOMOVE_BUG=1'],
    ['IMP_STORAGE_BACKEND=zfs', 'IMP_ZFS_ROOT=first/imp', 'IMP_ZFS_ALLOW_UIOMOVE_BUG=1'],
  ]);
});
