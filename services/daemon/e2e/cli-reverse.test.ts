import { expect, onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import {
  COUNT_PORT,
  GUEST_FORWARD_CONTRACT,
} from '@impz/daemon/test-utils/vm/guest-forward-contract';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  readImpToken,
  runImp,
  runShellInImp,
} from '@impz/e2e-harness/run-imp';
import { SSH_HOST, setupSshClient, startLocalSshAgent, startSsh } from '@impz/e2e-harness/run-ssh';
import { readText, startReverse } from '@impz/e2e-harness/start-proxy';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec, waitForGuestPathGone } from '@impz/e2e-harness/wait-for-exec';

// One stack for every release, so a forward stops before the agent and the
// imp go.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();
  const ssh = await setupSshClient();

  stack.defer(() => ssh.cleanup());

  const laptop = await startLocalSshAgent(ssh);

  stack.defer(() => laptop.stop());

  return { prefix: getSuitePrefix('reverse'), stack, client, ssh, laptop };
}

test('it lets a process in the imp reach a unix socket and a port on this machine', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}reach`;
  const socket = '/tmp/e2e-agent.sock';

  const page = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: { '/*': () => new Response('e2e-reverse-ok\n') },
  });

  ctx.stack.defer(() => page.stop(true));

  await runImp('new', name, '--image', resolveImageName('e2e-git'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const reverse = await startReverse(
    name,
    `${socket}:${ctx.laptop.socket}`,
    `0:${String(page.port)}`,
    `:${ctx.laptop.socket}`,
  );

  ctx.stack.defer(async () => {
    await reverse.stop();
  });

  const [path = '', port = '', own = ''] = reverse.guests;

  const listed = await runShellInImp(name, `SSH_AUTH_SOCK='${path}' ssh-add -l 2>&1`);
  const listedOwn = await runShellInImp(name, `SSH_AUTH_SOCK='${own}' ssh-add -l 2>&1`);

  const modes = await runShellInImp(
    name,
    `stat -c "%U %a" '${path}' '${own}' "$(dirname '${own}')"`,
  );

  const fetched = await runShellInImp(name, `wget -qO- http://127.0.0.1:${port}/`);
  const code = await reverse.stop();

  expect(path).toBe(socket);
  expect(own).toStartWith('/run/imp/forward/');
  expect(listed).toContain('imp-e2e-laptop (ED25519)');
  expect(listedOwn).toContain('imp-e2e-laptop (ED25519)');
  expect(modes).toBe('dev 600\ndev 600\ndev 700');
  expect(fetched).toBe('e2e-reverse-ok');
  expect(code).toBe(0);

  await waitForGuestPathGone(name, socket);
  await waitForGuestPathGone(name, dirname(own));
});

test('it reopens a port forward at the same port once the imp wakes, and a process in the imp reaches this machine again', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}again-port`;

  const page = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: { '/*': () => new Response('e2e-reverse-ok\n') },
  });

  ctx.stack.defer(() => page.stop(true));

  await runImp('new', name, '--image', resolveImageName('e2e-git'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const reverse = await startReverse(name, `4123:${String(page.port)}`);

  ctx.stack.defer(async () => {
    await reverse.stop();
  });

  const before = await runShellInImp(name, 'wget -qO- http://127.0.0.1:4123/');

  await runImp('sleep', name);
  await runImp('wake', name);
  await holdImp(name);

  await waitFor('the forward to listen again', () => {
    if (!new RegExp(`forwarding ${name}:4123 -> \\S+ again\\n`, 'v').test(reverse.readStderr())) {
      throw new Error(`impz proxy said ${reverse.readStderr()}`);
    }
  });

  const after = await runShellInImp(name, 'wget -qO- http://127.0.0.1:4123/');

  expect(before).toBe('e2e-reverse-ok');
  expect(after).toBe('e2e-reverse-ok');
});

test('it forwards a port and a unix socket in the imp to this machine with ssh -R', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}sshr`;
  const socket = '/tmp/e2e-ssh-r.sock';

  const page = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: { '/*': () => new Response('e2e-reverse-ok\n') },
  });

  ctx.stack.defer(() => page.stop(true));

  await runImp('new', name, '--image', resolveImageName('e2e-git'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const forward = startSsh(ctx.ssh, [
    '-N',
    '-o',
    'LogLevel=INFO',
    '-o',
    'ExitOnForwardFailure=yes',
    '-R',
    `0:127.0.0.1:${String(page.port)}`,
    '-R',
    `${socket}:${ctx.laptop.socket}`,
    `${name}@${SSH_HOST}`,
  ]);

  const log = readText(forward.childProcess.stderr);

  ctx.stack.defer(async () => {
    await forward.stop();
    await log.stop();
  });

  const port = await waitFor('ssh to allocate the port', () => {
    const allocated = /Allocated port (?<port>\d+) for remote forward/v.exec(log.read());

    if (allocated?.groups?.['port'] === undefined) {
      throw new Error(`ssh said ${log.read()}`);
    }

    return allocated.groups['port'];
  });

  await waitFor('the socket forward', async () => {
    const state = await runShellInImp(name, `if [ -S '${socket}' ]; then echo there; fi`);

    if (state !== 'there') {
      throw new Error(`no ${socket} yet`);
    }
  });

  const fetched = await runShellInImp(name, `wget -qO- http://127.0.0.1:${port}/`);
  const listed = await runShellInImp(name, `SSH_AUTH_SOCK='${socket}' ssh-add -l 2>&1`);

  expect(fetched).toBe('e2e-reverse-ok');
  expect(listed).toContain('imp-e2e-laptop (ED25519)');

  await forward.stop();

  await waitForGuestPathGone(name, socket);
});

test('it refuses ssh -R to a privileged port', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}low`;

  await runImp('new', name, '--image', resolveImageName('e2e-git'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const forward = startSsh(ctx.ssh, [
    '-N',
    '-o',
    'ExitOnForwardFailure=yes',
    '-R',
    '80:127.0.0.1:9',
    `${name}@${SSH_HOST}`,
  ]);

  ctx.stack.defer(() => forward.stop());

  const code = await forward.childProcess.exited;

  const stderr = await new Response(forward.childProcess.stderr).text();

  expect(code).toBe(255);
  expect(stderr).toContain('remote port forwarding failed for listen port 80');
});

// the real agent on a real VM; guest-forward-contract.test.ts runs the same cases on the stand-in
test.each(GUEST_FORWARD_CONTRACT)('it $title', async (row) => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}${randomBytes(4).toString('hex')}`;

  await ctx.client.imps.create({ name, image: resolveImageName('e2e-git'), memoryMib: 256 });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  await runShellInImp(
    name,
    [
      String.raw`printf '#!/bin/sh\necho "got $(wc -c) bytes"\n' > /tmp/count`,
      'chmod +x /tmp/count',
      `setsid nc -lk -p ${String(COUNT_PORT)} -s 127.0.0.1 -e /tmp/count >/dev/null 2>&1 &`,
    ].join('\n'),
  );

  const sendFromImp = (port: number, body: string) =>
    runShellInImp(name, `printf %s '${body}' | nc 127.0.0.1 ${String(port)}`);

  await waitFor('the server in the imp', () => sendFromImp(COUNT_PORT, 'up'));

  const token = await readImpToken();

  await row.check({ url: instance.apiUrl, token, name, sendFromImp });
});
