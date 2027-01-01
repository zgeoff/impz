import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { join } from 'node:path';
import { BUILD_CONTEXT_PATH } from '@impz/api';
import type { ImpContract } from '@impz/api';
import { readInBackground } from '@impz/shared/test-utils/read-in-background';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import { waitFor } from '@zgeoff/testing';
import { createTempDir } from '@zgeoff/testing/fs';
import invariant from 'tiny-invariant';
import { tryExecSocket } from '../../test-utils/api/try-exec-socket';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = createTempDir('impd-sign-in-').path;

  // each start on the same folder is a restart of impd, unless it names a database of its own
  const startImpd = async (nowMs: number, databasePath = join(dataDir, 'impd.sqlite')) => {
    const boot = stack.use(new AsyncDisposableStack());

    const harness = await startTestImpd(boot, {
      dataDir,
      rootToken: 'root-token',
      frozenClockMs: nowMs,
      openDatabase: (now) => openSharedDatabase(databasePath, now),
      guest: {
        exec: async (run) => {
          await once(run.closed, 'abort');

          return { code: 0 };
        },
      },
    });

    const sendCall = (path: string, input: object, cookie = '') =>
      harness.impd.api.app.handle(
        new Request(`http://impd.test/rpc/${path}`, {
          method: 'POST',
          headers: { origin: 'http://impd.test', 'content-type': 'application/json', cookie },
          body: JSON.stringify({ json: input }),
        }),
      );

    const signIn = async (token = 'root-token') => {
      const response = await sendCall('auth/login', { token });

      const [cookie = ''] = (response.headers.get('set-cookie') ?? '').split(';');

      invariant(response.ok && cookie !== '', 'The login set no cookie.');

      return cookie;
    };

    const buildBrowserClient = (cookie: string): RouterContractClient<ImpContract> =>
      createORPCClient(
        new RPCLink({
          origin: 'http://impd.test',
          url: '/rpc',
          headers: { cookie, 'sec-fetch-site': 'same-origin' },
          fetch: (url, init) => harness.impd.api.app.handle(new Request(url, init)),
        }),
      );

    return Object.assign(harness, {
      sendCall,
      signIn,
      buildBrowserClient,
      port: new URL(harness.url).port,
      stop: () => boot.disposeAsync(),
    });
  };

  // logs the cookie's session out in a process of its own, which dies beside the logout's commit
  const runLogoutCut = async (cookie: string, moment: 'before' | 'after') => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'test-utils/run-logout-cut.ts'),
        dataDir,
        '1800000000001',
        cookie,
        moment,
      ],
      { env: { ...process.env, TMPDIR: dataDir }, stdout: 'ignore', stderr: 'inherit' },
    );

    stack.defer(() => {
      child.kill('SIGKILL');
    });

    await child.exited;

    return child.signalCode;
  };

  return { startImpd, runLogoutCut };
}

test('it refuses a copy of the cookie after a logout, and after a restart', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const ended = await impd.signIn();

  impd.setClock(1_800_000_000_001);

  const other = await impd.signIn();

  await impd.sendCall('auth/logout', {}, ended);

  const copy = await impd.sendCall('imps/list', {}, ended);

  await impd.stop();

  const restarted = await ctx.startImpd(1_800_000_001_000);
  const copyAfterRestart = await restarted.sendCall('imps/list', {}, ended);
  const otherAfterRestart = await restarted.sendCall('imps/list', {}, other);

  expect({
    copy: copy.status,
    copyAfterRestart: copyAfterRestart.status,
    otherAfterRestart: otherAfterRestart.status,
  }).toStrictEqual({ copy: 401, copyAfterRestart: 401, otherAfterRestart: 200 });
});

test('it ends only what the logged-out session opened', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);

  await impd.createTestImage('sample');

  await createReadyImp(impd.client, { name: 'orchard', image: 'sample' });

  const openSession = async () => {
    const cookie = await impd.signIn();

    const browser = impd.buildBrowserClient(cookie);

    const controller = new AbortController();

    onTestFinished(() => {
      controller.abort();
    });

    const snapshot = await browser.events.snapshot();
    const events = await browser.events.stream(snapshot.position, { signal: controller.signal });
    const issued = await browser.exec.ticket({ name: 'orchard' });
    const unused = await browser.exec.ticket({ name: 'orchard' });

    const socket = new WebSocket(`ws://127.0.0.1:${impd.port}/exec?ticket=${issued.ticket}`);

    onTestFinished(() => {
      socket.close();
    });

    await once(socket, 'open');

    const started = once(socket, 'message');

    socket.send(JSON.stringify({ type: 'start', name: 'orchard', argv: ['sh'], tty: false }));

    await started;

    return { browser, stream: readInBackground(events), unused: unused.ticket, socket };
  };

  const ended = await openSession();

  impd.setClock(1_800_000_000_001);

  const other = await openSession();

  const closed = once(ended.socket, 'close');

  await ended.browser.auth.logout();

  const streamEnd = await ended.stream.ended;

  await closed;
  await createReadyImp(impd.client, { name: 'garden', image: 'sample' });

  await waitFor(() => {
    expect(
      other.stream.items.flatMap((event) => (event.ev === 'ImpAdded' ? [event.imp.name] : [])),
    ).toStrictEqual(['garden']);
  });

  expect({
    streamEnd,
    otherSocket: other.socket.readyState,
    endedTicket: await tryExecSocket(impd.port, `ticket=${ended.unused}`, 'orchard'),
    otherTicket: await tryExecSocket(impd.port, `ticket=${other.unused}`, 'orchard'),
  }).toStrictEqual({
    streamEnd: null,
    otherSocket: WebSocket.OPEN,
    endedTicket: 'rejected',
    otherTicket: expect.toInclude('started'),
  });
});

test('it ends a build upload under way when its session logs out, and keeps nothing of it', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const cookie = await impd.signIn();

  const paused = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(new Uint8Array(8));
    },
  });

  const upload = new Request(`http://impd.test${BUILD_CONTEXT_PATH}?name=orchard`, {
    method: 'POST',
    headers: { origin: 'http://impd.test', cookie },
    body: paused,
  });

  const uploading = impd.impd.api.app.handle(upload);

  await waitFor(async () => {
    const builds = await impd.client.images.builds();

    expect(builds.map((build) => build.name)).toStrictEqual(['orchard']);
  });

  await impd.sendCall('auth/logout', {}, cookie);

  const refused = await uploading;
  const left = await impd.client.images.builds();

  expect({ status: refused.status, left }).toStrictEqual({ status: 401, left: [] });
});

test('it refuses a write of a logged-out session that waited for the imp, and leaves the imp as it was', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);

  await impd.createTestImage('sample');

  const imp = await createReadyImp(impd.client, { name: 'orchard', image: 'sample' });
  const cookie = await impd.signIn();

  const held = Promise.withResolvers<void>();
  const holding = impd.impd.imps.withImpId(imp.id, () => held.promise);
  const waiting = impd.sendCall('imps/stop', { name: 'orchard' }, cookie);

  await waitFor(() => {
    expect(impd.impd.imps.countTurnQueue(imp.id)).toBe(2);
  });

  await impd.sendCall('auth/logout', {}, cookie);

  held.resolve();

  await holding;

  const refused = await waiting;
  const current = await impd.client.imps.get({ name: 'orchard' });

  expect({ status: refused.status, state: current.state }).toStrictEqual({
    status: 401,
    state: 'running',
  });
});

test('it ends every session whose cookie the browser sends', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const first = await impd.signIn();

  impd.setClock(1_800_000_000_001);

  const second = await impd.signIn();

  await impd.sendCall('auth/logout', {}, `imp_session=planted; ${first}; ${second}`);

  const firstCopy = await impd.sendCall('imps/list', {}, first);
  const secondCopy = await impd.sendCall('imps/list', {}, second);

  expect([firstCopy.status, secondCopy.status]).toStrictEqual([401, 401]);
});

test('it keeps the session and its cookie when the logout cannot be stored', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const cookie = await impd.signIn();

  impd.db.sqlite.run(`
    CREATE TRIGGER fail_logout BEFORE INSERT ON ended_sessions
    BEGIN SELECT RAISE(ABORT, 'test logout write failure'); END
  `);

  const logout = await impd.sendCall('auth/logout', {}, cookie);
  const session = await impd.sendCall('imps/list', {}, cookie);

  expect({
    logout: logout.status,
    cookies: logout.headers.getSetCookie(),
    session: session.status,
  }).toStrictEqual({ logout: 500, cookies: [], session: 200 });
});

test('it writes nothing for the cookie of a session that was ended already', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const cookie = await impd.signIn();

  await impd.sendCall('auth/logout', {}, cookie);

  impd.db.sqlite.run(`
    CREATE TRIGGER fail_logout BEFORE INSERT ON ended_sessions
    BEGIN SELECT RAISE(ABORT, 'test logout write failure'); END
  `);

  const again = await impd.sendCall('auth/logout', {}, cookie);

  expect({ status: again.status, cookies: again.headers.getSetCookie() }).toStrictEqual({
    status: 200,
    cookies: [expect.toStartWith('imp_session=;')],
  });
});

test('it clears the cookie of a session that has expired, and stores nothing', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const cookie = await impd.signIn();

  impd.setClock(1_802_592_000_000);

  const logout = await impd.sendCall('auth/logout', {}, cookie);

  expect({
    status: logout.status,
    cookies: logout.headers.getSetCookie(),
    ended: await impd.db.selectFrom('ended_sessions').selectAll().execute(),
  }).toStrictEqual({
    status: 200,
    cookies: [expect.toStartWith('imp_session=;')],
    ended: [],
  });
});

test('it forgets an ended session once its cookie has expired', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const first = await impd.signIn();

  impd.setClock(1_800_000_000_001);

  const second = await impd.signIn();

  await impd.sendCall('auth/logout', {}, first);
  await impd.sendCall('auth/logout', {}, second);

  impd.setClock(1_802_592_000_000);

  await impd.tickers.fire('sign-in.expiry');

  const kept = await impd.db.selectFrom('ended_sessions').select('expires_at_ms').execute();

  expect(kept).toStrictEqual([{ expires_at_ms: 1_802_592_000_001 }]);
});

test("it stays ended when impd is killed after the logout's commit", async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const cookie = await impd.signIn();

  await impd.stop();

  const signal = await ctx.runLogoutCut(cookie, 'after');
  const restarted = await ctx.startImpd(1_800_000_000_002);
  const session = await restarted.sendCall('imps/list', {}, cookie);

  expect({ signal, status: session.status }).toStrictEqual({ signal: 'SIGKILL', status: 401 });
});

test("it keeps the session when impd is killed before the logout's commit", async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const cookie = await impd.signIn();

  await impd.stop();

  const signal = await ctx.runLogoutCut(cookie, 'before');
  const restarted = await ctx.startImpd(1_800_000_000_002);
  const session = await restarted.sendCall('imps/list', {}, cookie);

  expect({ signal, status: session.status }).toStrictEqual({ signal: 'SIGKILL', status: 200 });
});

test('it keeps a session ended in a copy of the database', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd(1_800_000_000_000);
  const ended = await impd.signIn();

  impd.setClock(1_800_000_000_001);

  const other = await impd.signIn();

  await impd.sendCall('auth/logout', {}, ended);

  const copy = await impd.client.system.copyDatabase({ name: 'sign-in' });

  await impd.stop();

  const restored = await ctx.startImpd(1_800_000_001_000, copy.path);
  const endedSession = await restored.sendCall('imps/list', {}, ended);
  const otherSession = await restored.sendCall('imps/list', {}, other);

  expect([endedSession.status, otherSession.status]).toStrictEqual([401, 200]);
});
