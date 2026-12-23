import { expect, onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { runCommand } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp, runShellInImp } from '@impz/e2e-harness/run-imp';
import { SSH_HOST, readTapLinkLocal, runSsh, setupSshClient } from '@impz/e2e-harness/run-ssh';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { openCommandTerminal } from '@impz/e2e-harness/terminal';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';

// One stack for every release, so a forward stops before its imp goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();
  const ssh = await setupSshClient();

  stack.defer(() => ssh.cleanup());

  return { prefix: getSuitePrefix('ssh'), stack, client, ssh };
}

test('it runs a command over ssh and returns its output, stderr, exit status and connection', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}cmd`;

  await runImp('new', name, '--image', resolveImageName('e2e-tiny'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const result = await runSsh(ctx.ssh, name, ['echo out; echo err >&2; exit 7']);
  const env = await runSsh(ctx.ssh, name, ['echo "$SSH_CONNECTION"']);

  expect(result).toStrictEqual({ exitCode: 7, stdout: 'out\n', stderr: 'err\n' });
  expect(env.stdout).toMatch(/^\S+ \d+ \S+ 22\n$/u);
});

test('it gives a pty the terminal size and follows a resize', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}pty`;

  await runImp('new', name, '--image', resolveImageName('e2e-tiny'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const terminal = openCommandTerminal(
    ['ssh', ...ctx.ssh.configArgs, '-tt', `${name}@${SSH_HOST}`],
    {},
    { cols: 100, rows: 30 },
  );

  ctx.stack.defer(() => terminal.close());
  terminal.type('stty size\n');

  await terminal.waitForText('30 100');

  const since = terminal.readOutput().length;

  terminal.resize(120, 40);
  terminal.type('stty size\n');

  await terminal.waitForText('40 120', since);

  terminal.type('exit 3\n');

  const code = await terminal.exited;

  expect(code).toBe(3);
});

test('it copies a file both ways with scp, and serves sftp without an sftp-server in the image', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}scp`;
  const local = join(ctx.ssh.directory, 'blob');
  const back = join(ctx.ssh.directory, 'blob.back');
  const blob = randomBytes(4 * 1024 * 1024);

  await runImp('new', name, '--image', resolveImageName('e2e-tiny'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  writeFileSync(local, blob);

  const started = Date.now();

  const up = await runCommand([
    'scp',
    ...ctx.ssh.configArgs,
    local,
    `${name}@${SSH_HOST}:/tmp/blob`,
  ]);

  writeMetric('sshScp4MibMs', Date.now() - started);

  const down = await runCommand([
    'scp',
    ...ctx.ssh.configArgs,
    `${name}@${SSH_HOST}:/tmp/blob`,
    back,
  ]);

  const sftp = await runCommand(['sftp', ...ctx.ssh.configArgs, '-b', '-', `${name}@${SSH_HOST}`], {
    stdin: 'cd /tmp\nmkdir sftp-dir\nls -l blob\n',
  });

  const listed = await runShellInImp(name, 'ls -d /tmp/sftp-dir');

  expect(up.exitCode).toBe(0);
  expect(down.exitCode).toBe(0);
  expect(readFileSync(back)).toStrictEqual(blob);

  expect(sftp).toStrictEqual({
    exitCode: 0,
    stdout: expect.toInclude(String(blob.byteLength)),
    stderr: expect.toBeString(),
  });

  expect(listed).toBe('/tmp/sftp-dir');
});

// The API listens dual-stack: without its ip6tables rule, a guest reaches it
// over the tap's IPv6 link-local address.
test('it lets a guest reach no host port, over IPv4 or IPv6 link-local', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}ports`;

  await runImp('new', name, '--image', resolveImageName('e2e-tiny'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const hostIp = await runShellInImp(name, "ip route | awk '/^default/ {print $3}'");
  const linkLocal = await readTapLinkLocal(name);

  const probed = await runShellInImp(
    name,
    [
      'probe() { if nc -w 2 "$1" "$2" </dev/null >/dev/null 2>&1; then echo open; else echo closed; fi; }',
      'probe ::1 8080',
      `probe ${hostIp} 22`,
      `probe ${linkLocal}%eth0 22`,
      `probe ${linkLocal}%eth0 7070`,
    ].join('\n'),
  );

  const [control, ssh, sshOverIpv6, apiOverIpv6] = probed.split('\n');

  expect(control).toBe('open');
  expect(ssh).toBe('closed');
  expect(sshOverIpv6).toBe('closed');
  expect(apiOverIpv6).toBe('closed');
});
