import { expect, onTestFinished, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestExecHandler } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';
import { listApiCalls } from '../../services/access/storage/list-api-calls';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedGrant } from '../../test-utils/secrets/seed-grant';
import { openSshChannel } from '../../test-utils/surface/open-ssh-channel';
import { openSshClient } from '../../test-utils/surface/open-ssh-client';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ports = claimFreePorts(1, { cleanup: 'manual' });

  stack.defer(ports.release);

  const guest: { exec: TestExecHandler } = {
    exec: (run) => {
      run.stdout.write(`${run.env['HTTPS_PROXY'] ?? ''} ${run.env['GH_TOKEN'] ?? ''}`);

      return { code: 0 };
    },
  };

  const harness = await startTestImpd(stack, {
    env: { IMP_SSH_PORT: String(ports.take()) },

    guest: { exec: (run) => guest.exec(run) },
  });

  const key = generateEd25519Key();

  await writeFile(join(harness.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, {
    mode: 0o600,
  });

  await harness.createTestImage('ubuntu');

  const connect = (username: string, privateKey = key.private) =>
    openSshClient({ host: '127.0.0.1', port: harness.config.sshPort ?? 0, username, privateKey });

  return { harness, key, guest, connect };
}

test('it gives a program over ssh the broker variables of the imp’s grant', async () => {
  const ctx = await setupTest();

  await ctx.harness.impd.imps.createImp({ name: 'dev' });
  await ctx.harness.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx.harness, 'dev', 'gh');

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.harness.config.sshPort ?? 0,
    username: 'dev',
    privateKey: ctx.key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('env', done);
  });

  const result = await opened.result;

  expect(result).toMatchObject({
    code: 0,
    stdout: expect.stringMatching(/^http:\/\/[\d.]+:\d+ imp-broker-placeholder$/v),
  });
});

test('it runs no program on an open connection once an update moves the imp out of the token’s project', async () => {
  const ctx = await setupTest();

  const key = generateEd25519Key();

  await ctx.harness.client.imps.create({ name: 'dev', project: 'orchard' });

  await ctx.harness.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
    sshKeys: [key.public],
  });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.harness.config.sshPort ?? 0,
    username: 'orchard/dev',
    privateKey: key.private,
  });

  await ctx.harness.client.imps.update({ name: 'orchard/dev', project: 'vault' });

  const opened = await openSshChannel((done) => {
    client.exec('env', done);
  });

  const result = await opened.result;

  const calls = await waitFor(async () => {
    const listed = await listApiCalls(
      ctx.harness.impd.db,
      { kind: 'name', project: 'vault', name: 'dev' },
      10,
      null,
    );

    const opens = listed.filter((call) => call.procedure === 'ssh');

    expect(opens).toHaveLength(1);

    return opens;
  });

  expect({ result, outcomes: calls.map((call) => call.outcome) }).toStrictEqual({
    result: {
      code: 255,
      signal: null,
      stdout: '',
      stderr: 'imp: NOT_FOUND: imp orchard/dev not found\n',
    },
    outcomes: ['NOT_FOUND'],
  });
});

test('it wakes a sleeping imp for an authenticated command after refusing an unknown login and key', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = (run) => {
    run.stdout.write('awake\n');

    return { code: 0 };
  };

  await ctx.harness.client.imps.create({ name: 'dev' });
  await ctx.harness.client.imps.sleep({ name: 'dev' });

  const unknown = generateEd25519Key();

  await expect(ctx.connect('absent')).rejects.toThrow(
    'All configured authentication methods failed',
  );

  await expect(ctx.connect('dev', unknown.private)).rejects.toThrow(
    'All configured authentication methods failed',
  );

  const before = await ctx.harness.client.imps.get({ name: 'dev' });
  const client = await ctx.connect('dev');

  const opened = await openSshChannel((done) => {
    client.exec('echo awake', done);
  });

  const result = await opened.result;
  const after = await ctx.harness.client.imps.get({ name: 'dev' });

  expect([before.state, after.state, result]).toStrictEqual([
    'sleeping',
    'running',
    { code: 0, signal: null, stdout: 'awake\n', stderr: '' },
  ]);
});

test('it carries the initial terminal size, a resize and the program exit over ssh', async () => {
  const ctx = await setupTest();

  const started = Promise.withResolvers<void>();

  ctx.guest.exec = async (run) => {
    const resized = Promise.withResolvers<void>();

    run.stdout.write(JSON.stringify(run.size));

    run.onResize((size) => {
      run.stdout.write(JSON.stringify(size));
      resized.resolve();
    });

    started.resolve();

    await resized.promise;

    return { code: 3 };
  };

  await ctx.harness.client.imps.create({ name: 'dev' });

  const client = await ctx.connect('dev');

  const opened = await openSshChannel((done) => {
    client.exec('stty size', { pty: { cols: 100, rows: 30, term: 'xterm' } }, done);
  });

  await started.promise;

  opened.channel.setWindow(40, 120, 0, 0);

  const result = await opened.result;

  expect(result).toStrictEqual({
    code: 3,
    signal: null,
    stderr: '',
    stdout: '{"cols":100,"rows":30}{"cols":120,"rows":40}',
  });
});

test('it releases the login use if the client leaves before the wake finishes', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.harness.client, { name: 'dev' });

  await ctx.harness.client.imps.sleep({ name: 'dev' });

  const gate = ctx.harness.fake.hold('guestResume');

  onTestFinished(gate.release);

  const client = await ctx.connect('dev');

  const closed = Promise.withResolvers<void>();

  client.once('close', closed.resolve);

  await gate.reached;

  const tracker = ctx.harness.impd.imps.tracker;
  const usesDuringWake = tracker.count(imp.id, 'ssh');

  client.end();

  await closed.promise;

  gate.release();

  const after = await waitFor(async () => {
    const current = await ctx.harness.client.imps.get({ name: 'dev' });

    expect(current.state).toBe('running');

    return { state: current.state, uses: tracker.count(imp.id, 'ssh') };
  });

  expect({ usesDuringWake, after }).toStrictEqual({
    usesDuringWake: 1,
    after: { state: 'running', uses: 0 },
  });
});

test('it audits each SSH program refused by a moving imp during the login wake', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.harness.client, { name: 'dev' });

  await ctx.harness.client.imps.sleep({ name: 'dev' });

  await updateImpMove(ctx.harness.db, imp.id, 'sending');

  const client = await ctx.connect('dev');

  const opened = await Promise.all([
    openSshChannel((done) => {
      client.exec('echo first', done);
    }),
    openSshChannel((done) => {
      client.exec('echo second', done);
    }),
  ]);

  const results = await Promise.all(opened.map((channel) => channel.result));

  const refusal = {
    code: 255,
    signal: null,
    stdout: '',
    stderr: 'imp: MOVING: dev is moving between hosts; try again in 30 s\n',
  };

  expect(results).toStrictEqual([refusal, refusal]);

  const calls = await waitFor(
    async () => {
      const listed = await listApiCalls(ctx.harness.db, { kind: 'id', id: imp.id }, 10, null);

      const entries = listed.filter((call) => call.procedure === 'ssh');

      expect(entries).toHaveLength(2);

      return entries;
    },
    { label: 'one audit entry per refused program', timeoutMs: 1000 },
  );

  const audited = {
    at: expect.toBeValidDate(),
    procedure: 'ssh',
    actor: 'ssh',
    actorName: 'key ssh-ed25519',
    imp: 'dev',
    outcome: 'MOVING',
    durationMs: expect.toBeNumber(),
  } as const;

  expect(calls).toStrictEqual([audited, audited]);
});

test('it audits a command an ssh login opens as the key that logged in', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  const client = await ctx.connect('dev');

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  await opened.result;

  const calls = await waitFor(async () => {
    const listed = await listApiCalls(
      ctx.harness.db,
      { kind: 'name', project: null, name: 'dev' },
      10,
      null,
    );

    const opens = listed.filter((call) => call.procedure === 'ssh');

    expect(opens).toHaveLength(1);

    return opens;
  });

  expect(calls).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      procedure: 'ssh',
      actor: 'ssh',
      actorName: 'key ssh-ed25519',
      imp: 'dev',
      outcome: 'ok',
      durationMs: expect.toBeNumber(),
    },
  ]);
});

test('it runs sftp as the file server of the system drive', async () => {
  const ctx = await setupTest();

  const runs: (readonly string[])[] = [];

  ctx.guest.exec = (run) => {
    runs.push(run.argv);

    return { code: 0 };
  };

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  const client = await ctx.connect('dev');

  const opened = await openSshChannel((done) => {
    client.subsys('sftp', done);
  });

  await opened.result;

  expect(runs).toStrictEqual([['/run/imp/sys/imp-agent', 'sftp']]);
});

test('it runs a command for an ssh login named by an imp’s project and name', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = () => ({ code: 7 });

  await ctx.harness.client.imps.create({ name: 'pr-142', project: 'shop' });

  const client = await ctx.connect('shop/pr-142');

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result.code).toBe(7);
});

test('it wakes the imp for a new program on the same login after a forced sleep', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = (run) => {
    run.stdout.write('awake\n');

    return { code: 0 };
  };

  await createReadyImp(ctx.harness.client, { name: 'dev' });

  const client = await ctx.connect('dev');

  const first = await openSshChannel((done) => {
    client.exec('echo awake', done);
  });

  await first.result;

  await ctx.harness.client.imps.sleep({ name: 'dev', force: true });

  const opened = await openSshChannel((done) => {
    client.exec('echo awake', done);
  });

  const result = await opened.result;
  const after = await ctx.harness.client.imps.get({ name: 'dev' });

  expect({ state: after.state, result }).toStrictEqual({
    state: 'running',
    result: { code: 0, signal: null, stdout: 'awake\n', stderr: '' },
  });
});

test('it closes SSH connections before shutdown sleeps their imps', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.harness.client, { name: 'dev' });
  const client = await ctx.connect('dev');

  const closed = Promise.withResolvers<void>();

  client.once('close', closed.resolve);

  const gate = ctx.harness.fake.hold('sleep');

  onTestFinished(gate.release);

  const stopping = ctx.harness.impd.shutdown({ sleepImps: true });

  await gate.reached;

  const usesAtSleep = ctx.harness.impd.imps.tracker.count(imp.id, 'ssh');

  await closed.promise;

  gate.release();

  const stopped = await stopping;

  const ssh = ctx.harness.impd.parts.find((part) => part.name === 'ssh');
  const sshSteps = stopped.steps.filter((step) => step.step === 'ssh');

  expect({ usesAtSleep, isDone: stopped.isDone, open: ssh?.open, sshSteps }).toStrictEqual({
    usesAtSleep: 0,
    isDone: true,
    open: expect.any(Function),
    sshSteps: [{ step: 'ssh', outcome: 'stopped' }],
  });
});
