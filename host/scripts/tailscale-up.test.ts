import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubTailscale } from '@impz/scripts/test-utils/create-stub-tailscale';
import { waitFor } from '@zgeoff/testing';
import { createStubBin } from '@zgeoff/testing/bin';

// The output goes to files, so a wait the script leaves in the background
// holds no pipe open.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-tailscale-up-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const resolvConf = join(directory, 'resolv.conf');

  // the script reads it at every start; Docker's embedded DNS needs no change
  writeFileSync(resolvConf, 'nameserver 127.0.0.11\n');

  // The script polls in loops of up to 150 calls with a sleep between them, and a kit stand-in
  // costs a process of its own on each, so the sleep is the real `true`, which waits for nothing.
  symlinkSync(Bun.which('true') ?? 'true', join(directory, 'sleep'));

  return {
    directoryPath: directory,
    resolvConf,
    tailscale: createStubTailscale(directory),
    out: join(directory, 'out'),
    err: join(directory, 'err'),
  };
}

test('it joins again with the key when the saved node holds other tags than it asks for', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');

  // tailscaled runs already, and the script's waits pass at once
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  expect(result.exitCode).toBe(0);
  expect(ctx.tailscale.readCalls('up')).toHaveLength(1);
  expect(ctx.tailscale.readCalls('up')[0]).toContain('--force-reauth');
  expect(ctx.tailscale.readNode().Self.Tags).toStrictEqual(['tag:imp-e2e']);
});

test('it keeps the saved node when it holds the tags it asks for, in any order', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:b', 'tag:a'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_TAGS: 'tag:a,tag:b',
      },
    },
  );

  expect(result.exitCode).toBe(0);
  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
});

test('it keeps a saved tag:imp node with the key when no tags are asked for', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
      },
    },
  );

  expect(result.exitCode).toBe(0);
  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
});

test('it takes the saved node down and fails without a key when it holds other tags', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: the node holds tag:imp, not tag:imp-e2e; give an auth key to join again\n',
  );

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
  expect(ctx.tailscale.readNode().BackendState).toBe('Stopped');
});

test('it fails without a key when the saved node needs a login', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'NeedsLogin',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
      },
    },
  );

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: the saved node state is NeedsLogin, not Running; give an auth key to join again\n',
  );

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
});

test('it fails with the log tail when tailscaled does not open its socket', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');

  // no tailscaled runs yet; the one the script starts logs and exits without
  // a socket, and the script's waits for the socket last until it has logged
  createStubBin(ctx.directoryPath, 'ps');

  createStubBin(ctx.directoryPath, 'tailscaled', {
    script: "#!/bin/bash\necho 'tailscaled: no tun device'",
  });

  createStubBin(ctx.directoryPath, 'sleep', {
    script: `#!/bin/bash\n[ -s '${join(ctx.directoryPath, 'state', 'tailscaled.log')}' ] || /bin/sleep "$@"`,
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_SOCKET: join(ctx.directoryPath, 'run', 'tailscaled.sock'),
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '30',
      },
    },
  );

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: tailscaled did not start; log tail:\ntailscaled: no tun device\n',
  );
});

test('it takes a node in memory down without a key or state when it holds other tags', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: 'mem',
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: the node holds tag:imp, not tag:imp-e2e; give an auth key to join again\n',
  );

  expect(ctx.tailscale.readNode().BackendState).toBe('Stopped');
});

test('it takes a node in memory down without a key or state while it is not Running yet', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.holdStart();

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: 'mem',
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: the node in memory is not Running, so its tags are unchecked; taking it down\n',
  );

  expect(ctx.tailscale.readCalls('down')).toHaveLength(1);
});

test('it takes the node down when it is not Running after it joins, when it asks for tags', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: { HostName: 'imp', Tags: [], TailscaleIPs: ['100.64.0.7'], DNSName: 'imp.ts.net.' },
  });

  ctx.tailscale.holdStart();

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: 'mem',
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  expect(result.exitCode).toBe(1);

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: backend state Starting, not Running; taking it down, since its tags are unchecked\n',
  );

  expect(ctx.tailscale.readCalls('up')).toHaveLength(1);
  expect(ctx.tailscale.readCalls('down')).toHaveLength(1);
});

test('it fails and leaves the node up when it is not Running after it joins, when it asks for no tags', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: { HostName: 'imp', Tags: [], TailscaleIPs: ['100.64.0.7'], DNSName: 'imp.ts.net.' },
  });

  ctx.tailscale.holdStart();

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: 'mem',
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
        TAILSCALE_AUTHKEY: 'fake-key',
      },
    },
  );

  expect(result.exitCode).toBe(1);
  expect(readFileSync(ctx.err, 'utf8')).toBe('tailscale-up: backend state Starting, not Running\n');
  expect(ctx.tailscale.readCalls('up')).toHaveLength(1);
  expect(ctx.tailscale.readCalls('down')).toStrictEqual([]);
});

test('it exits 0 and waits in the background while the saved node is still Starting', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.holdStart();

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
      },
    },
  );

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.out, 'utf8')).toBe(
    'tailscale-up: the saved node is still Starting after 15 s; going on, and waiting for it in the background\n',
  );
});

test('it joins again with the key once a slow saved node is Running with other tags', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.holdStart();

  Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  ctx.tailscale.releaseStart();

  const up = await waitFor(
    () => {
      const [call] = ctx.tailscale.readCalls('up');

      if (call === undefined) {
        throw new Error('no tailscale up yet');
      }

      return call;
    },
    { timeoutMs: 20_000 },
  );

  expect(up).toContain('--force-reauth');

  await waitFor(() => {
    expect(ctx.tailscale.readNode().Self.Tags).toStrictEqual(['tag:imp-e2e']);
  });
});

test('it takes a slow saved node down without a key once it is Running with other tags', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.holdStart();

  Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  ctx.tailscale.releaseStart();

  await waitFor(
    () => {
      expect(ctx.tailscale.readNode().BackendState).toBe('Stopped');
    },
    { timeoutMs: 20_000 },
  );

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: the node holds tag:imp, not tag:imp-e2e; give an auth key to join again\n',
  );

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
});

test('it says without a key that a slow saved node is Running on another control server', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.writePrefs({ ControlURL: 'http://headscale-old.test:8080' });
  ctx.tailscale.holdStart();

  Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  ctx.tailscale.releaseStart();

  await waitFor(
    () => {
      expect(readFileSync(ctx.err, 'utf8')).toBe(
        'tailscale-up: the saved node is on http://headscale-old.test:8080, not http://headscale.test:8080; give an auth key to join it\n',
      );
    },
    { timeoutMs: 20_000 },
  );

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
});

test('it gives up in the background without a key once a slow saved node needs a login', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'NeedsLogin',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.holdStart();

  Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
      },
    },
  );

  ctx.tailscale.releaseStart();

  await waitFor(
    () => {
      expect(readFileSync(ctx.err, 'utf8')).toBe(
        'tailscale-up: the saved node is NeedsLogin; give an auth key to join again\n',
      );
    },
    { timeoutMs: 20_000 },
  );

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
});

test('it takes a saved node down that is still not Running after the wait, when it asks for tags', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.holdStart();

  Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
        IMP_TAILSCALE_WAIT_TRIES: '3',
      },
    },
  );

  await waitFor(() => {
    expect(ctx.tailscale.readCalls('down')).toHaveLength(1);
  });

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: the saved node is still Starting after 30 min; taking it down, since its tags are unchecked\n',
  );
});

test('it never puts the key on the command line', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
      },
    },
  );

  expect(ctx.tailscale.readCalls('up').join('\n')).not.toContain('fake-key');
});

test('it joins Tailscale as tag:imp when no login server is given', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'NeedsLogin',
    Self: { HostName: '', Tags: [], TailscaleIPs: [], DNSName: '' },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
      },
    },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([
    expect.stringMatching(
      /^up --reset --auth-key=file:\S+ --hostname=imp --advertise-tags=tag:imp --accept-dns=false --timeout=60s$/u,
    ),
  ]);
});

test('it keeps the saved node with the key when it is on the login server already', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp-e2e'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.imp-e2e.test.',
    },
  });

  ctx.tailscale.writePrefs({ ControlURL: 'http://headscale.test:8080' });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_TAGS: 'tag:imp-e2e',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  expect(result.exitCode).toBe(0);
  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);
});

test('it joins the login server again with the key when the saved node is on another Headscale server', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp-e2e'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.imp-e2e.test.',
    },
  });

  ctx.tailscale.writePrefs({ ControlURL: 'http://headscale-old.test:8080' });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([
    expect.stringMatching(
      /^up --reset --force-reauth --auth-key=file:\S+ --hostname=imp --login-server=http:\/\/headscale\.test:8080 --accept-dns=false --timeout=60s$/u,
    ),
  ]);
});

test('it joins the login server again with the key when the saved node is on Tailscale', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([
    expect.stringMatching(
      /^up --reset --force-reauth --auth-key=file:\S+ --hostname=imp --login-server=http:\/\/headscale\.test:8080 --accept-dns=false --timeout=60s$/u,
    ),
  ]);
});

test('it joins the login server again with the key when the saved node is on Tailscale under another hostname', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp-old',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp-old.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([
    expect.stringMatching(
      /^up --reset --force-reauth --auth-key=file:\S+ --hostname=imp --login-server=http:\/\/headscale\.test:8080 --accept-dns=false --timeout=60s$/u,
    ),
  ]);
});

test('it keeps a saved node on Tailscale without a key and says it is not on the login server', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  expect(result.exitCode).toBe(0);
  expect(ctx.tailscale.readCalls('up')).toStrictEqual([]);

  expect(readFileSync(ctx.err, 'utf8')).toBe(
    'tailscale-up: the saved node is on Tailscale, not http://headscale.test:8080; give an auth key to join it\n',
  );
});

test('it joins the login server again with the key when a node in memory is on Tailscale', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([
    expect.stringMatching(
      /^up --reset --force-reauth --auth-key=file:\S+ --hostname=imp --login-server=http:\/\/headscale\.test:8080 --accept-dns=false --timeout=60s$/u,
    ),
  ]);
});

test('it joins the login server again with the key once a slow saved node is Running on Tailscale', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  writeFileSync(join(ctx.directoryPath, 'state', 'tailscaled.state'), 'saved');
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'Running',
    Self: {
      HostName: 'imp',
      Tags: ['tag:imp'],
      TailscaleIPs: ['100.64.0.7'],
      DNSName: 'imp.tail1234.ts.net.',
    },
  });

  ctx.tailscale.holdStart();

  Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        IMP_TAILSCALE_POLL_TRIES: '3',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  ctx.tailscale.releaseStart();

  const up = await waitFor(
    () => {
      const [call] = ctx.tailscale.readCalls('up');

      if (call === undefined) {
        throw new Error('no tailscale up yet');
      }

      return call;
    },
    { timeoutMs: 20_000 },
  );

  expect(up).toMatch(
    /^up --reset --force-reauth --auth-key=file:\S+ --hostname=imp --login-server=http:\/\/headscale\.test:8080 --accept-dns=false --timeout=60s$/u,
  );
});

test('it joins the login server without advertising tags, which its key carries', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'state'));
  createStubBin(ctx.directoryPath, 'ps', { script: '#!/bin/bash\necho S' });

  ctx.tailscale.writeNode({
    BackendState: 'NeedsLogin',
    Self: { HostName: '', Tags: [], TailscaleIPs: [], DNSName: '' },
  });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      '"$0" >"$1" 2>"$2"',
      new URL('tailscale-up.sh', import.meta.url).pathname,
      ctx.out,
      ctx.err,
    ],
    {
      env: {
        PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
        IMP_RESOLV_CONF: ctx.resolvConf,
        IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
        IMP_TAILSCALE_HOSTNAME: 'imp',
        TAILSCALE_AUTHKEY: 'fake-key',
        IMP_TAILSCALE_LOGIN_SERVER: 'http://headscale.test:8080',
      },
    },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.tailscale.readCalls('up')).toStrictEqual([
    expect.stringMatching(
      /^up --reset --auth-key=file:\S+ --hostname=imp --login-server=http:\/\/headscale\.test:8080 --accept-dns=false --timeout=60s$/u,
    ),
  ]);
});

test('it refuses an IMP_TAILSCALE_POLL_TRIES that is not a whole number, before it polls', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync([new URL('tailscale-up.sh', import.meta.url).pathname], {
    env: {
      PATH: `${ctx.tailscale.bin}:${process.env['PATH'] ?? ''}`,
      IMP_RESOLV_CONF: ctx.resolvConf,
      IMP_TAILSCALE_STATE_DIR: join(ctx.directoryPath, 'state'),
      IMP_TAILSCALE_POLL_TRIES: 'bogus',
    },
  });

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    calls: ctx.tailscale.readCalls('up'),
  }).toStrictEqual({
    exitCode: 1,
    stderr: 'tailscale-up: IMP_TAILSCALE_POLL_TRIES=bogus is not a whole number of tries\n',
    calls: [],
  });
});
