import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import invariant from 'tiny-invariant';
import { readImageByName } from '../../platform/db/create-image';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';
import { buildStubZfsStorage } from '../vm/build-stub-zfs-storage';
import {
  TARGET_URL,
  createMoveHosts,
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from './create-move-hosts';
import { makeStubDroppedCommit } from './make-stub-dropped-commit';

test('#setupMoveHosts moves a stopped imp from the source to the target', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await hosts.runMove('dev');
  const moved = await hosts.targetApp.client.imps.get({ name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(moved.state).toBe('stopped');
  expect(hosts.commits).toStrictEqual(['dev']);
});

test('#setupMoveHosts moves an imp from the target back to the source', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  const status = await hosts.runMoveBack('dev');
  const back = await hosts.sourceApp.client.imps.get({ name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(back.state).toBe('stopped');

  expect(hosts.targetApp.client.imps.get({ name: 'dev' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#setupMoveHosts records one commit report for a move resumed on a reissued ticket', async () => {
  const hosts = await setupMoveHosts({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  const ticket = await hosts.targetApp.client.moves.reissue({
    from: hosts.sourceIssuer,
    name: 'dev',
  });

  await hosts.sourceApp.client.moves.resume({
    peer: hosts.targetIssuer,
    name: 'dev',
    ticket: ticket.ticket,
  });

  expect(hosts.commits).toStrictEqual(['dev']);
});

test('#setupMoveHosts hands its hook each request to the target, with both hosts', async () => {
  const paths: string[] = [];
  const isTarget: boolean[] = [];

  const hosts = await setupMoveHosts({
    hook: (request, forward, peers) => {
      paths.push(new URL(request.url).pathname);
      isTarget.push(peers.target === hosts.target && peers.sourceApp === hosts.sourceApp);

      return forward();
    },
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  expect(paths).toStrictEqual(['/move/offer', '/move/receive', '/move/receive', '/move/commit']);
  expect(isTarget).toStrictEqual([true, true, true, true]);
});

test('#setupMoveHosts sends the request a hook forwards in place of the one sent', async () => {
  const hosts = await setupMoveHosts({
    hook: (request, forward) =>
      request.url.endsWith('/move/offer')
        ? forward(
            new Request(`${TARGET_URL}/move/nowhere`, {
              method: 'POST',
              headers: request.headers,
              body: new Uint8Array([1]),
            }),
          )
        : forward(),
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await hosts.runMove('dev');

  expect(status.error).toContain('offer: the target answered 404 no such move step');
});

test('#createMoveHosts gives up waiting for a move that never ends', async () => {
  const held = Promise.withResolvers<undefined>();

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = await createMoveHosts(stack, {
    moveTimeoutMs: 50,
    hook: async (request, forward) => {
      if (request.url.endsWith('/move/receive')) {
        await held.promise;
      }

      return forward();
    },
  });

  // the held send ends before the hosts go
  stack.defer(async () => {
    held.resolve(undefined);

    await hosts.sourceApp.client.moves.abort({ name: 'dev' });
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.sourceApp.client.imps.stop({ name: 'dev' });

  expect(hosts.runMove('dev')).rejects.toThrow('the move of dev never ended');
});

test('#setupMoveHosts reports the target warm facts on both hosts when shared', async () => {
  const hosts = await setupMoveHosts({ isShared: true });
  const source = await hosts.sourceApp.client.moves.facts();
  const target = await hosts.targetApp.client.moves.facts();

  expect(source).toStrictEqual(target);
});

test('#setupMoveHosts reports each host its own warm facts when not shared', async () => {
  const hosts = await setupMoveHosts();
  const source = await hosts.sourceApp.client.moves.facts();
  const target = await hosts.targetApp.client.moves.facts();

  expect(source).not.toStrictEqual(target);
});

test('#setupMoveHosts removes both data dirs once the test ends', async () => {
  const hosts = await setupMoveHosts();

  onTestFinished(() => {
    expect(existsSync(hosts.source.dataDir)).toBe(false);
    expect(existsSync(hosts.target.dataDir)).toBe(false);
  });

  expect(existsSync(hosts.source.dataDir)).toBe(true);
});

test('#createMoveHosts releases both hosts with the stack it was given', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = await createMoveHosts(stack);

  await stack.disposeAsync();

  expect(existsSync(hosts.source.dataDir)).toBe(false);
  expect(existsSync(hosts.target.dataDir)).toBe(false);
});

test('#createUbuntuImage makes the ubuntu image with the config a create reads', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);

  const image = await readImageByName(hosts.source.db, 'ubuntu');

  expect(image?.digest).toBe('sha256:ubuntu');

  expect(readFileSync(buildImagePaths(hosts.source.dataDir, 'sha256:ubuntu').config, 'utf8')).toBe(
    '{}',
  );
});

test('#createZfsUbuntuImage makes the ubuntu image as a dataset on the pool', async () => {
  const zfs = buildStubZfsStorage('tank/imp');

  const hosts = await setupMoveHosts({ source: { createStorage: zfs.createStorage } });

  await createZfsUbuntuImage(hosts.source);

  const image = await readImageByName(hosts.source.db, 'ubuntu');

  invariant(image);

  const rootfs = await hosts.source.storage.openPart(image.storageKey, 'disk');

  expect(image.digest).toBe('sha256:ubuntu');
  expect(zfs.readPool().listDatasets()).toContain(`tank/imp/artifacts/${image.storageKey}`);
  expect(readFileSync(rootfs, 'utf8')).toBe('rootfs');
});

test('#setupMoveHosts hands a hook a respond that sends a request to the target without a new signature', async () => {
  const answers: number[] = [];

  const hosts = await setupMoveHosts({
    hook: async (request, forward, hookHosts) => {
      if (!request.url.endsWith('/move/offer')) {
        return forward();
      }

      const buffer = await request.arrayBuffer();

      const bytes = new Uint8Array(buffer);

      bytes.set([(bytes.at(-1) ?? 0) ^ 0xff], bytes.length - 1);

      const response = await hookHosts.respond(
        new Request(request.url, { method: 'POST', headers: request.headers, body: bytes }),
      );

      answers.push(response.status);

      return response;
    },
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  expect(answers).toStrictEqual([400]);
});
