import { expect, mock, onTestFinished, test } from 'bun:test';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import {
  ExitSchema,
  FRAME_TYPES,
  StartedSchema,
  decodeJsonPayload,
  encodeFrame,
  encodeJsonFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { BROKER_ENV_NAMES } from '@impz/api';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { buildRefused } from '../../../core/tables/refused';
import { waitForOutcome } from '../../../test-utils/imps/wait-for-outcome';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildStubExecReplies } from '../../../test-utils/vm/build-stub-exec-replies';
import { dialStubAgent } from '../../../test-utils/vm/dial-stub-agent';
import type { CertificateRows } from './create-certificate-rows';
import {
  buildBrokerEnv,
  buildInstallArgv,
  buildInstallInput,
  createGuestTrust,
  runBundleInstall,
} from './guest-trust';
import type { InstallBundle, TrustedImp } from './guest-trust';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-trust-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const install = mock<InstallBundle>(() => Promise.resolve());
  const write = mock<CertificateRows['write']>(() => Promise.resolve(null));
  const trust = createGuestTrust({ input: 'input', install, rows: { write } });

  return { stack, directoryPath: directory, install, write, trust };
}

test('it sets only the variables that a secret’s placeholders may never name', () => {
  const env = buildBrokerEnv({
    proxyUrl: 'http://10.66.0.1:7081',
    placeholders: [],
    placeholder: 'imp-broker-placeholder',
  });

  expect(env.map((entry) => entry.slice(0, entry.indexOf('=')))).toStrictEqual([
    ...BROKER_ENV_NAMES,
  ]);
});

test('it gives an exec both spellings of the proxy, the CA bundle and the placeholders', () => {
  expect(
    buildBrokerEnv({
      proxyUrl: 'http://10.66.0.1:7081',
      placeholders: ['GH_TOKEN', 'GITHUB_TOKEN'],
      placeholder: 'imp-broker-placeholder',
    }),
  ).toStrictEqual([
    'HTTPS_PROXY=http://10.66.0.1:7081',
    'https_proxy=http://10.66.0.1:7081',
    'NO_PROXY=localhost,127.0.0.1,::1',
    'no_proxy=localhost,127.0.0.1,::1',
    'NODE_USE_ENV_PROXY=1',
    'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
    'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
    'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
    'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
    'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
    'GH_TOKEN=imp-broker-placeholder',
    'GITHUB_TOKEN=imp-broker-placeholder',
  ]);
});

test("it builds the bundle from the guest's own roots and the broker CA", async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.directoryPath, 'roots.pem'),
    'GUEST ROOTS, A CA THE GUEST ADDED INCLUDED\n',
  );

  const install = Bun.spawnSync(
    buildInstallArgv(join(ctx.directoryPath, 'imp', 'broker-ca.pem'), [
      join(ctx.directoryPath, 'missing.pem'),
      join(ctx.directoryPath, 'roots.pem'),
    ]),
    {
      stdin: Buffer.from(
        buildInstallInput('-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----'),
      ),
    },
  );

  expect(install.exitCode).toBe(0);

  expect(readFileSync(join(ctx.directoryPath, 'imp', 'broker-ca.pem'), 'utf8')).toBe(
    'GUEST ROOTS, A CA THE GUEST ADDED INCLUDED\n\n' +
      '-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----\n',
  );
});

test('it leaves the bundle file as it was when the same bundle is installed again', async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.directoryPath, 'roots.pem'), 'GUEST ROOTS\n');

  const argv = buildInstallArgv(join(ctx.directoryPath, 'imp', 'broker-ca.pem'), [
    join(ctx.directoryPath, 'roots.pem'),
  ]);

  const input = Buffer.from(
    buildInstallInput('-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----'),
  );

  Bun.spawnSync(argv, { stdin: input });

  const before = statSync(join(ctx.directoryPath, 'imp', 'broker-ca.pem')).ino;

  Bun.spawnSync(argv, { stdin: input });

  expect(statSync(join(ctx.directoryPath, 'imp', 'broker-ca.pem')).ino).toBe(before);
});

test('it gives a guest without roots the host roots and the broker CA', async () => {
  const ctx = await setupTest();

  const install = Bun.spawnSync(
    buildInstallArgv(join(ctx.directoryPath, 'imp', 'broker-ca.pem'), [
      join(ctx.directoryPath, 'missing.pem'),
    ]),
    {
      stdin: Buffer.from(
        buildInstallInput('-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----'),
      ),
    },
  );

  expect(install.exitCode).toBe(0);

  expect(readFileSync(join(ctx.directoryPath, 'imp', 'broker-ca.pem'), 'utf8')).toBe(
    `${rootCertificates.join('\n')}\n\n-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----\n`,
  );
});

test("it installs into a path that holds a quote and spaces, since paths are the script's arguments", async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.directoryPath, "guest's roots.pem"), 'GUEST ROOTS\n');

  const install = Bun.spawnSync(
    buildInstallArgv(join(ctx.directoryPath, "it's imp", 'broker-ca.pem'), [
      join(ctx.directoryPath, "guest's roots.pem"),
    ]),
    {
      stdin: Buffer.from(
        buildInstallInput('-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----'),
      ),
    },
  );

  expect(install.exitCode).toBe(0);

  expect(readFileSync(join(ctx.directoryPath, "it's imp", 'broker-ca.pem'), 'utf8')).toBe(
    'GUEST ROOTS\n\n-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----\n',
  );
});

test('it refuses an install input without the roots marker and writes no bundle', async () => {
  const ctx = await setupTest();

  const install = Bun.spawnSync(
    buildInstallArgv(join(ctx.directoryPath, 'imp', 'broker-ca.pem'), [
      join(ctx.directoryPath, 'missing.pem'),
    ]),
    { stdin: Buffer.from('-----BEGIN CERTIFICATE-----\nBROKER\n-----END CERTIFICATE-----\n') },
  );

  expect(install.exitCode).toBe(1);

  expect(install.stderr.toString()).toBe(
    "install-broker-ca: stdin has no '# imp: host roots' line\n",
  );

  expect(readdirSync(join(ctx.directoryPath, 'imp'))).toStrictEqual([]);
});

test('it answers a failed install as not installed, with why, and logs it', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  ctx.install.mockRejectedValue(new Error('no sh'));

  const outcome = await ctx.trust.ensure(
    { id: 'imp-1', name: 'dev', vmId: 'v_7' },
    dialStubAgent('/vsock'),
  );

  expect(outcome).toStrictEqual({ installed: false, detail: 'no sh' });

  expect(logs).toStrictEqual([
    'WARNING impd.imps imp=dev broker CA not installed, so programs get no broker variables until it is: no sh',
  ]);

  expect(ctx.write).not.toHaveBeenCalled();
});

test('it counts an install as done when a claimed imp refuses its row', async () => {
  const ctx = await setupTest();

  ctx.write.mockResolvedValue(buildRefused('MOVING', 'dev is moving away'));

  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dialStubAgent('/vsock'));

  const again = await ctx.trust.ensure(
    { id: 'imp-1', name: 'dev', vmId: 'v_7' },
    dialStubAgent('/vsock'),
  );

  expect(again).toStrictEqual({ installed: true });
  expect(ctx.install).toHaveBeenCalledOnce();
});

test('it counts an install as done when its row cannot be written, and logs why', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  ctx.write.mockRejectedValue(new Error('disk I/O error'));

  const outcome = await ctx.trust.ensure(
    { id: 'imp-1', name: 'dev', vmId: 'v_7' },
    dialStubAgent('/vsock'),
  );

  expect(outcome).toStrictEqual({ installed: true });

  expect(logs).toStrictEqual([
    'WARNING impd.imps imp=dev the broker CA is installed, and its row is not written: disk I/O error',
  ]);
});

test('it tries a failed install again on the next exec', async () => {
  const ctx = await setupTest();

  ctx.install.mockRejectedValueOnce(new Error('no sh'));

  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dialStubAgent('/vsock'));

  const again = await ctx.trust.ensure(
    { id: 'imp-1', name: 'dev', vmId: 'v_7' },
    dialStubAgent('/vsock'),
  );

  expect(again).toStrictEqual({ installed: true });
  expect(ctx.install).toHaveBeenCalledTimes(2);
});

test('it keeps a successful install for the rest of the boot', async () => {
  const ctx = await setupTest();

  const dial = dialStubAgent('/vsock');

  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dial);

  const again = await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dial);

  expect(again).toStrictEqual({ installed: true });

  expect(ctx.install).toHaveBeenCalledExactlyOnceWith(dial, 'input', {
    id: 'imp-1',
    name: 'dev',
    vmId: 'v_7',
  });
});

test('it runs one install for execs that ask at once', async () => {
  const ctx = await setupTest();

  const gate = Promise.withResolvers<void>();
  const imp: TrustedImp = { id: 'imp-1', name: 'dev', vmId: 'v_7' };

  ctx.install.mockReturnValue(gate.promise);

  const first = ctx.trust.ensure(imp, dialStubAgent('/vsock'));
  const second = ctx.trust.ensure(imp, dialStubAgent('/vsock'));

  gate.resolve();

  const outcomes = await Promise.all([first, second]);

  expect(outcomes).toStrictEqual([{ installed: true }, { installed: true }]);
  expect(ctx.install).toHaveBeenCalledOnce();
});

test('it installs again for a new VM ID', async () => {
  const ctx = await setupTest();

  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dialStubAgent('/vsock'));
  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_8' }, dialStubAgent('/vsock'));

  expect(ctx.install).toHaveBeenCalledTimes(2);
});

test('it keeps the install of a new VM when the news that the last VM ended comes late', async () => {
  const ctx = await setupTest();

  const gate = Promise.withResolvers<void>();
  const next: TrustedImp = { id: 'imp-1', name: 'dev', vmId: 'v_8' };

  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dialStubAgent('/vsock'));

  ctx.install.mockReturnValue(gate.promise);

  const atStart = ctx.trust.ensure(next, dialStubAgent('/vsock'));

  ctx.trust.forget('v_7');

  const atCommand = ctx.trust.ensure(next, dialStubAgent('/vsock'));

  gate.resolve();

  await Promise.all([atStart, atCommand]);

  expect(ctx.install).toHaveBeenCalledTimes(2);
});

test('it installs again for a VM that it was told to forget', async () => {
  const ctx = await setupTest();

  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dialStubAgent('/vsock'));

  ctx.trust.forget('v_7');

  await ctx.trust.ensure({ id: 'imp-1', name: 'dev', vmId: 'v_7' }, dialStubAgent('/vsock'));

  expect(ctx.install).toHaveBeenCalledTimes(2);
});

test('it runs the install as root through the agent with the input on stdin', async () => {
  const ctx = await setupTest();

  const agent = await startStubAgent(
    join(ctx.directoryPath, 'v.sock'),
    buildStubExecReplies({
      started: [encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 })],
      exited: [encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code: 0, signal: 0 })],
    }),
    { stack: ctx.stack },
  );

  await runBundleInstall(dialStubAgent(join(ctx.directoryPath, 'v.sock')), 'the bundle input');

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'exec',
    argv: [
      '/bin/sh',
      '-c',
      readFileSync(join(import.meta.dir, 'install-broker-ca.sh'), 'utf8'),
      'install-broker-ca',
      '/etc/imp/broker-ca.pem',
      '# imp: host roots',
      '/etc/ssl/certs/ca-certificates.crt',
      '/etc/pki/tls/certs/ca-bundle.crt',
      '/etc/ssl/ca-bundle.pem',
      '/etc/ssl/cert.pem',
    ],
    tty: false,
    user: '0',
  });

  expect(
    agent.received
      .filter((frame) => frame.type === FRAME_TYPES.stdin)
      .map((frame) => new TextDecoder().decode(frame.payload)),
  ).toStrictEqual(['the bundle input']);
});

test('it throws the exit code of an install that fails, and none of the text that it wrote', async () => {
  const ctx = await setupTest();

  await startStubAgent(
    join(ctx.directoryPath, 'v.sock'),
    (socket, _request, frames) => {
      if (frames.length === 1) {
        socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));

        socket.write(
          encodeFrame(FRAME_TYPES.stderr, new TextEncoder().encode('text of the guest\n')),
        );

        socket.write(encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code: 2, signal: 0 }));
      }
    },
    { stack: ctx.stack },
  );

  const dial = dialStubAgent(join(ctx.directoryPath, 'v.sock'));

  await expect(runBundleInstall(dial, 'input')).rejects.toThrowWithMessage(
    Error,
    'the install exited 2',
  );
});

test.each([
  {
    how: 'refuses the install',
    frame: encodeJsonFrame(FRAME_TYPES.response, {
      error: { code: 'TEXT_OF_THE_GUEST', message: 'text of the guest' },
    }),
    message: "the guest's agent did not run the install",
  },
  {
    how: 'answers with a frame that cannot be read',
    frame: encodeFrame(FRAME_TYPES.response, new TextEncoder().encode('text of the guest')),
    message: "the guest's agent did not run the install",
  },
  {
    how: 'ends the install with a signal',
    frame: Buffer.concat([
      encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }),
      encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code: 0, signal: 9 }),
    ]),
    message: 'signal 9 ended the install',
  },
])('it throws text of its own when the agent $how', async (row) => {
  const ctx = await setupTest();

  await startStubAgent(
    join(ctx.directoryPath, 'v.sock'),
    (socket, _request, frames) => {
      if (frames.length === 1) {
        socket.write(row.frame);
      }
    },
    { stack: ctx.stack },
  );

  const dial = dialStubAgent(join(ctx.directoryPath, 'v.sock'));

  await expect(runBundleInstall(dial, 'input')).rejects.toThrowWithMessage(Error, row.message);
});

test('it throws when the agent ends the install without an exit', async () => {
  const ctx = await setupTest();

  await startStubAgent(
    join(ctx.directoryPath, 'v.sock'),
    (socket, _request, frames) => {
      if (frames.length === 1) {
        socket.end(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
      }
    },
    { stack: ctx.stack },
  );

  const dial = dialStubAgent(join(ctx.directoryPath, 'v.sock'));

  await expect(runBundleInstall(dial, 'input')).rejects.toThrowWithMessage(
    Error,
    'the install ended without an exit',
  );
});

test('it cuts off an install that outlasts its timeout', async () => {
  const ctx = await setupTest();

  await startStubAgent(
    join(ctx.directoryPath, 'v.sock'),
    (socket, _request, frames) => {
      if (frames.length === 1) {
        socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
      }
    },
    { stack: ctx.stack },
  );

  const dial = dialStubAgent(join(ctx.directoryPath, 'v.sock'));

  await expect(runBundleInstall(dial, 'input', { timeoutMs: 0 })).rejects.toThrowWithMessage(
    Error,
    'the install did not finish within 0 ms',
  );
});

test('it counts the wait for STARTED against the install deadline', async () => {
  const ctx = await setupTest();

  const reached = Promise.withResolvers<Socket>();
  const path = join(ctx.directoryPath, 'v.sock');

  await startStubAgent(
    path,
    (socket) => {
      reached.resolve(socket);
    },
    { stack: ctx.stack },
  );

  const clock = createFakeClock();
  const opening = runBundleInstall(dialStubAgent(path), 'input', { startTimer: clock.schedule });

  const socket = await reached.promise;

  onTestFinished(() => socket.destroy());

  clock.advance(10_000);

  const outcome = await waitForOutcome(opening, 500);

  expect(outcome).toBe('failed');

  await expect(opening).rejects.toThrow('the install did not finish within 10000 ms');
});

test('it gives an install 10 seconds to finish', async () => {
  const ctx = await setupTest();

  await startStubAgent(
    join(ctx.directoryPath, 'v.sock'),
    (socket, _request, frames) => {
      if (frames.length === 1) {
        socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
      }

      if (frames.at(-1)?.type === FRAME_TYPES.stdinEof) {
        socket.write(encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code: 0, signal: 0 }));
      }
    },
    { stack: ctx.stack },
  );

  const startTimer = mock<(cut: () => void, durationMs: number) => () => void>(() => () => {});

  await runBundleInstall(dialStubAgent(join(ctx.directoryPath, 'v.sock')), 'input', { startTimer });

  expect(startTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 10_000);
});
