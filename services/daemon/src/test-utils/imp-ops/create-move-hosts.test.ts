import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import invariant from 'tiny-invariant';
import { readImageByName } from '../../services/images/storage/create-image';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';
import { buildStubZfsStorage } from '../vm/build-stub-zfs-storage';
import {
  createMoveHosts,
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from './create-move-hosts';

test('#setupMoveHosts moves a stopped imp from the source to the target', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'dev' });

  const sent = await hosts.runMove('dev');
  const moved = await hosts.target.client.imps.get({ name: 'dev' });
  const left = await hosts.source.client.imps.list();

  expect({ sent, state: moved.state, left }).toStrictEqual({
    sent: { ticket: expect.any(String) },
    state: 'stopped',
    left: [],
  });
});

test('#setupMoveHosts moves an imp from the target back to the source', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');
  await hosts.runMoveBack('dev');

  const back = await hosts.source.client.imps.get({ name: 'dev' });
  const left = await hosts.target.client.imps.list();

  expect({ state: back.state, left }).toStrictEqual({ state: 'stopped', left: [] });
});

test('#setupMoveHosts moves a sleeping imp with its memory between shared hosts', async () => {
  const hosts = await setupMoveHosts({ isShared: true });

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'dev', image: 'ubuntu' });

  await hosts.source.client.imps.sleep({ name: 'dev' });
  await hosts.runMove('dev');

  const moved = await hosts.target.client.imps.get({ name: 'dev' });

  expect(moved.state).toBe('sleeping');
});

test('#setupMoveHosts refuses to move a sleeping imp between hosts that are not shared', async () => {
  const hosts = await setupMoveHosts();

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'dev', image: 'ubuntu' });

  await hosts.source.client.imps.sleep({ name: 'dev' });

  await expect(hosts.runMove('dev')).rejects.toMatchObject({ code: 'COLD' });
});

test('#setupMoveHosts shows each hook the calls of its host', async () => {
  const sent = new Set<string>();
  const received = new Set<string>();

  const hosts = await setupMoveHosts({
    hook: (request, forward) => {
      sent.add(new URL(request.url).pathname);

      return forward(request);
    },
    targetHook: (request, forward) => {
      received.add(new URL(request.url).pathname.replace(/[a-f\d]{64}$/u, '<hex>'));

      return forward(request);
    },
  });

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'dev' });
  await hosts.runMove('dev');

  expect({ sent: [...sent], received: [...received].toSorted() }).toStrictEqual({
    sent: ['/move/check', '/move/open'],
    received: ['/move/accept', '/move/done', '/move/set/blob/<hex>', '/move/set/index'],
  });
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
