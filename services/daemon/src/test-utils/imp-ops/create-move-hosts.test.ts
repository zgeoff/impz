import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import invariant from 'tiny-invariant';
import { readImageByName } from '../../services/images/storage/create-image';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';
import { buildStubZfsStorage } from '../vm/build-stub-zfs-storage';
import {
  TARGET_URL,
  createMoveHosts,
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from './create-move-hosts';

test('#setupMoveHosts moves a stopped imp from the source to the target', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.source.imps.createImp({
    name: 'dev',
    image: await hosts.source.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await hosts.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await hosts.runMove('dev');
  const moved = await hosts.targetApp.client.imps.get({ name: 'dev' });

  expect(status).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved.state).toBe('stopped');
  expect(hosts.commits).toStrictEqual(['dev']);
});

test('#setupMoveHosts moves an imp from the target back to the source', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  await hosts.source.imps.createImp({
    name: 'dev',
    image: await hosts.source.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  const status = await hosts.runMoveBack('dev');
  const back = await hosts.sourceApp.client.imps.get({ name: 'dev' });

  expect(status).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(back.state).toBe('stopped');

  await expect(hosts.targetApp.client.imps.get({ name: 'dev' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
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

  await hosts.source.imps.createImp({
    name: 'dev',
    image: await hosts.source.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  expect(paths).toStrictEqual(['/move/open']);
  expect(isTarget).toStrictEqual([true]);
});

test('#setupMoveHosts sends the request a hook forwards in place of the one sent', async () => {
  const hosts = await setupMoveHosts({
    hook: (request, forward) =>
      request.url.endsWith('/move/open')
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

  await hosts.source.imps.createImp({
    name: 'dev',
    image: await hosts.source.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await hosts.sourceApp.client.imps.stop({ name: 'dev' });

  // the target answers the forwarded request's path as no step it knows
  await expect(hosts.runMove('dev')).rejects.toThrow(/does not take moves over sets/u);
});

test('#setupMoveHosts reports the target warm facts on both hosts when shared', async () => {
  const hosts = await setupMoveHosts({ isShared: true });

  const source = hosts.source.impd.moves.readFacts();
  const target = hosts.target.impd.moves.readFacts();

  expect(source).toStrictEqual(target);
});

test('#setupMoveHosts reports each host its own warm facts when not shared', async () => {
  const hosts = await setupMoveHosts();

  const source = hosts.source.impd.moves.readFacts();
  const target = hosts.target.impd.moves.readFacts();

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
      if (!request.url.endsWith('/move/open')) {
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

  await hosts.source.imps.createImp({
    name: 'dev',
    image: await hosts.source.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await hosts.sourceApp.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev').catch(() => null);

  expect(answers).toStrictEqual([400]);
});
