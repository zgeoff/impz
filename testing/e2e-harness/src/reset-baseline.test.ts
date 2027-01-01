import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import type { ImpClient } from '@impz/client';
import {
  buildImagePaths,
  buildMockNewImage,
  createHeldMove,
  createImage,
  createMoveHosts,
  createUbuntuImage,
  readCheckpointById,
  readPeerStep,
} from '@impz/daemon/test-utils';
import type { PeerStep } from '@impz/daemon/test-utils';
import { runArtifactRetention } from '@impz/daemon/test-utils/vm/run-artifact-retention';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import invariant from 'tiny-invariant';
import {
  removeImageIfPresent,
  removeImpIfPresent,
  removeNetworkIfPresent,
  removeOAuthClientIfPresent,
  removeSecretIfPresent,
  removeTokenIfPresent,
  resetBaseline,
} from './reset-baseline';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // one impd and its root client, for a test that cleans up on a single host
  const startImpd = async () => {
    const harness = await startTestImpd(stack, { rootToken: 'root-token' });

    const sendClientRequest = (request: Request) => harness.impd.api.app.handle(request);

    const client = createImpClient({
      url: 'http://impd.test',
      token: 'root-token',
      fetch: sendClientRequest,
    });

    return {
      stack,
      client,
      db: harness.db,
      storage: harness.storage,
      dataDir: harness.dataDir,
      vmm: harness.fake,
      impd: harness.impd,
      createTestImage: harness.createTestImage,
    };
  };

  // Two hosts whose target holds the call or read it names until the target gives the move up: it
  // refuses an abort, or it tells the source that it drops the imp. The source answers the drop
  // only once the held read has ended, so the drop frees it before it goes on.
  const startHeldMoveHosts = async (held: PeerStep) => {
    const reached = Promise.withResolvers<void>();
    const freed = Promise.withResolvers<void>();

    const hosts = await createMoveHosts(stack, {
      targetHook: async (request, forward) => {
        const step = readPeerStep(request);

        if (step === 'drop') {
          freed.resolve();
        }

        if (step === held) {
          reached.resolve();

          await freed.promise;
        }

        return forward(request);
      },
    });

    const rootClient = createImpClient({
      url: 'http://impd.test',
      token: TEST_TOKEN,
      fetch: (request: Request) => hosts.target.impd.api.app.handle(request),
    });

    // the target's calls, where an abort of a move frees the held step once it settles
    const targetClient = {
      imps: rootClient.imps,
      networks: rootClient.networks,
      secrets: rootClient.secrets,
      auth: rootClient.auth,
      tokens: rootClient.tokens,
      images: rootClient.images,
      operations: rootClient.operations,
      moves: {
        list: rootClient.moves.list,
        status: rootClient.moves.status,
        abort: async (...args: Parameters<ImpClient['moves']['abort']>) => {
          try {
            return await rootClient.moves.abort(...args);
          } finally {
            freed.resolve();
          }
        },
      },
    };

    // Starts the move, and returns once the target holds the step, or fails when the move ends
    // before it gets there.
    const startHeldMove = async (name: string) => {
      const moving = Promise.allSettled([hosts.runMove(name)]);

      await Promise.race([
        reached.promise,
        moving.then(([sent]) => {
          throw new Error(`the move of ${name} ended before the target held ${held}`, {
            cause: sent,
          });
        }),
      ]);

      // in an object, because an async function that returns a promise waits for it
      return { moving };
    };

    return { ...hosts, targetClient, startHeldMove };
  };

  return { stack, startImpd, startHeldMoveHosts };
}

test('#resetBaseline removes the imps a journey named with its prefix, with their checkpoints', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });

  const made = await host.client.checkpoints.create({
    name: 'e2e-x-dev',
    label: 'cp1',
    waitSeconds: 25,
  });

  const checkpoint = made.result;

  invariant(checkpoint);

  const stored = await readCheckpointById(host.db, checkpoint.id);

  invariant(stored);

  const checkpointDisk = await host.storage.openPart(stored.storageKey, 'disk');
  const impsBefore = await host.client.imps.list();

  const hadCheckpointDisk = existsSync(checkpointDisk);

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });
  await runArtifactRetention(host);

  const imps = await host.client.imps.list();

  expect(impsBefore.map((row) => row.name)).toStrictEqual(['e2e-x-dev']);
  expect(hadCheckpointDisk).toBeTrue();
  expect(imps).toBeEmpty();
  expect(existsSync(checkpointDisk)).toBeFalse();
});

test('#resetBaseline removes the networks a journey named with its prefix', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.networks.create({ name: 'e2e-x-lab' });

  const before = await host.client.networks.list();

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const after = await host.client.networks.list();

  expect(before.map((network) => network.name)).toStrictEqual(['e2e-x-lab']);
  expect(after).toBeEmpty();
});

test('#resetBaseline removes the secrets a journey named with its prefix, and their grants to other imps', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'dev' });

  await host.client.secrets.add({ name: 'e2e-x-gh', kind: 'github', value: 'ghp_e2e' });
  await host.client.grants.add({ name: 'dev', secret: 'e2e-x-gh' });

  const secretsBefore = await host.client.secrets.list();
  const grantsBefore = await host.client.grants.listNames({ name: 'dev' });

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const secrets = await host.client.secrets.list();
  const grants = await host.client.grants.listNames({ name: 'dev' });

  expect(secretsBefore.map((secret) => secret.name)).toStrictEqual(['e2e-x-gh']);
  expect(grantsBefore).toStrictEqual(['e2e-x-gh']);
  expect(secrets).toBeEmpty();
  expect(grants).toBeEmpty();
});

test('#resetBaseline removes a prefixed imp together with the grants it holds', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });

  await host.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_owner' });
  await host.client.grants.add({ name: 'e2e-x-dev', secret: 'gh' });

  const grantsBefore = await host.client.grants.listNames({ name: 'e2e-x-dev' });

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const secrets = await host.client.secrets.list();

  expect(grantsBefore).toStrictEqual(['gh']);
  expect(secrets.map((secret) => secret.imps)).toStrictEqual([[]]);
});

test('#resetBaseline removes the tokens a journey named with its prefix', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.tokens.create({ name: 'e2e-x-reader', scope: 'read' });

  const before = await host.client.tokens.list();

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const after = await host.client.tokens.list();

  expect(before.map((token) => token.name)).toStrictEqual(['e2e-x-reader']);
  expect(after).toBeEmpty();
});

test('#resetBaseline removes the OAuth clients a journey named with its prefix', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.auth.client.add({
    name: 'e2e-x-conn',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  });

  const before = await host.client.auth.client.list();

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const after = await host.client.auth.client.list();

  expect(before.map((client) => client.name)).toStrictEqual(['e2e-x-conn']);
  expect(after).toBeEmpty();
});

test('#resetBaseline removes the images a journey named with its prefix, after the imps that boot them', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();
  const ubuntu = await host.createTestImage('ubuntu');

  const prefixedImage = buildMockNewImage({ name: 'e2e-x-img', sizeBytes: 6 });

  await Bun.write(buildImagePaths(host.dataDir, prefixedImage.digest).rootfs, 'rootfs');

  await createImage(host.db, prefixedImage);
  await createReadyImp(host.client, { name: 'e2e-x-dev', image: 'e2e-x-img' });

  const before = await host.client.images.list();

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const after = await host.client.images.list();

  expect(before.map((image) => image.name)).toIncludeSameMembers([ubuntu.name, 'e2e-x-img']);
  expect(after.map((image) => image.name)).toStrictEqual([ubuntu.name]);
});

test('#resetBaseline removes the templates a journey made from its imps', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();
  const ubuntu = await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });

  await host.client.templates.create({ imp: 'e2e-x-dev', name: 'e2e-x-golden', waitSeconds: 25 });

  const before = await host.client.images.list();

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const after = await host.client.images.list();

  expect(before.map((image) => image.name)).toIncludeSameMembers([ubuntu.name, 'e2e-x-golden']);
  expect(after.map((image) => image.name)).toStrictEqual([ubuntu.name]);
});

test('#resetBaseline removes the broker test upstreams file a journey wrote', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  const upstreams = join(host.dataDir, 'broker-test-upstreams.json');

  await Bun.write(upstreams, '{"ca":"","upstreams":{}}');

  const hadUpstreams = existsSync(upstreams);

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  expect(hadUpstreams).toBeTrue();
  expect(existsSync(upstreams)).toBeFalse();
});

test('#resetBaseline removes what any of several prefixes names', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.networks.create({ name: 'e2e-x-lab' });
  await host.client.networks.create({ name: 'e2e-y-lab' });

  const before = await host.client.networks.list();

  await resetBaseline({
    client: host.client,
    prefixes: ['e2e-x-', 'e2e-y-'],
    dataDir: host.dataDir,
  });

  const after = await host.client.networks.list();

  expect(before.map((network) => network.name)).toIncludeSameMembers(['e2e-x-lab', 'e2e-y-lab']);
  expect(after).toBeEmpty();
});

test('#resetBaseline never removes what another owner named, a near-miss prefix included', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();
  const ubuntu = await host.createTestImage('ubuntu');

  for (const name of ['e2e-tiny-0123abcd', 'e2e-xy-img']) {
    const image = buildMockNewImage({ name, sizeBytes: 6 });

    await Bun.write(buildImagePaths(host.dataDir, image.digest).rootfs, 'rootfs');

    await createImage(host.db, image);
  }

  await createReadyImp(host.client, { name: 'e2e-y-dev', image: 'e2e-tiny-0123abcd' });
  await createReadyImp(host.client, { name: 'e2e-xy-dev' });

  await host.client.networks.create({ name: 'lab' });
  await host.client.networks.create({ name: 'e2e-xy-lab' });
  await host.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_owner' });
  await host.client.secrets.add({ name: 'e2e-xy-gh', kind: 'github', value: 'ghp_near' });
  await host.client.tokens.create({ name: 'reader', scope: 'read' });
  await host.client.tokens.create({ name: 'e2e-xy-reader', scope: 'read' });

  for (const name of ['conn', 'e2e-xy-conn']) {
    await host.client.auth.client.add({
      name,
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    });
  }

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const imps = await host.client.imps.list();
  const images = await host.client.images.list();
  const networks = await host.client.networks.list();
  const secrets = await host.client.secrets.list();
  const tokens = await host.client.tokens.list();
  const clients = await host.client.auth.client.list();

  expect(imps.map((imp) => imp.name)).toIncludeSameMembers(['e2e-xy-dev', 'e2e-y-dev']);

  expect(images.map((image) => image.name)).toIncludeSameMembers([
    'e2e-tiny-0123abcd',
    'e2e-xy-img',
    ubuntu.name,
  ]);

  expect(networks.map((network) => network.name)).toIncludeSameMembers(['e2e-xy-lab', 'lab']);
  expect(secrets.map((secret) => secret.name)).toIncludeSameMembers(['e2e-xy-gh', 'gh']);
  expect(tokens.map((token) => token.name)).toIncludeSameMembers(['e2e-xy-reader', 'reader']);
  expect(clients.map((client) => client.name)).toIncludeSameMembers(['conn', 'e2e-xy-conn']);
});

test('#resetBaseline fails when impd refuses to remove what the prefix names', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  const image = buildMockNewImage({ name: 'e2e-x-img', sizeBytes: 6 });

  await Bun.write(buildImagePaths(host.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(host.db, image);
  await createReadyImp(host.client, { name: 'dev', image: 'e2e-x-img' });

  await expect(
    resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('#resetBaseline ends the open move of an imp, then removes the imp', async () => {
  const ctx = setupTest();

  const held = await createHeldMove(ctx.stack, 'e2e-x-dev');

  const source = held.source;
  const sendSourceRequest = (request: Request) => source.impd.api.app.handle(request);

  const client = createImpClient({
    url: 'http://impd.test',
    token: TEST_TOKEN,
    fetch: sendSourceRequest,
  });

  const before = await client.moves.list();

  await resetBaseline({ client, prefixes: ['e2e-x-'], dataDir: source.dataDir });

  const after = await client.moves.list();
  const imps = await client.imps.list();

  expect({ before: before.length, after, imps }).toStrictEqual({ before: 1, after: [], imps: [] });
});

test('#resetBaseline removes an imp that a failed boot left in error', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  host.vmm.queue('boot', 'fail');

  await expect(createReadyImp(host.client, { name: 'e2e-x-dev' })).rejects.toMatchObject({
    code: 'CREATE_FAILED',
  });

  const before = await host.client.imps.list();

  await resetBaseline({ client: host.client, prefixes: ['e2e-x-'], dataDir: host.dataDir });

  const after = await host.client.imps.list();

  expect(before.map((imp) => [imp.name, imp.state])).toStrictEqual([['e2e-x-dev', 'error']]);
  expect(after).toBeEmpty();
});

test('#removeImpIfPresent removes the imp it names', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });
  await removeImpIfPresent(host.client, 'e2e-x-dev');

  const imps = await host.client.imps.list();

  expect(imps).toBeEmpty();
});

test('#removeImpIfPresent passes over an imp that is already gone', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await expect(removeImpIfPresent(host.client, 'e2e-x-dev')).toResolve();
});

test('#removeImpIfPresent ends the open move of an imp, then removes the imp', async () => {
  const ctx = setupTest();

  const held = await createHeldMove(ctx.stack, 'e2e-x-dev');

  const source = held.source;
  const sendSourceRequest = (request: Request) => source.impd.api.app.handle(request);

  const client = createImpClient({
    url: 'http://impd.test',
    token: TEST_TOKEN,
    fetch: sendSourceRequest,
  });

  await removeImpIfPresent(client, 'e2e-x-dev');

  const imps = await client.imps.list();

  expect(imps).toBeEmpty();
});

test('#removeImpIfPresent waits on a target for a move it can no longer give up, then removes the imp', async () => {
  const ctx = setupTest();

  const hosts = await ctx.startHeldMoveHosts('accept');

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'e2e-x-dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'e2e-x-dev' });

  const started = await hosts.startHeldMove('e2e-x-dev');

  await removeImpIfPresent(hosts.targetClient, 'e2e-x-dev');

  const [[sent], imps, open] = await Promise.all([
    started.moving,
    hosts.targetClient.imps.list(),
    hosts.targetClient.moves.list(),
  ]);

  expect({ sent, imps, open }).toStrictEqual({
    sent: { status: 'fulfilled', value: { ticket: expect.any(String) } },
    imps: [],
    open: [],
  });
});

test('#removeImpIfPresent gives up a move that a target still fetches before it has the imp', async () => {
  const ctx = setupTest();

  const hosts = await ctx.startHeldMoveHosts('index');

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'e2e-x-dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'e2e-x-dev' });

  const started = await hosts.startHeldMove('e2e-x-dev');

  await removeImpIfPresent(hosts.targetClient, 'e2e-x-dev');

  const [[sent], imps, open] = await Promise.all([
    started.moving,
    hosts.targetClient.imps.list(),
    hosts.targetClient.moves.list(),
  ]);

  expect({ sent: sent?.status, imps, open }).toStrictEqual({
    sent: 'rejected',
    imps: [],
    open: [],
  });
});

test('#resetBaseline waits on a target for a move of a prefixed imp it can no longer give up, then removes the imp', async () => {
  const ctx = setupTest();

  const hosts = await ctx.startHeldMoveHosts('accept');

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'e2e-x-dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'e2e-x-dev' });

  const started = await hosts.startHeldMove('e2e-x-dev');

  await resetBaseline({
    client: hosts.targetClient,
    prefixes: ['e2e-x-'],
    dataDir: hosts.target.dataDir,
  });

  const [[sent], imps, open] = await Promise.all([
    started.moving,
    hosts.targetClient.imps.list(),
    hosts.targetClient.moves.list(),
  ]);

  expect({ sent, imps, open }).toStrictEqual({
    sent: { status: 'fulfilled', value: { ticket: expect.any(String) } },
    imps: [],
    open: [],
  });
});

test('#removeImpIfPresent fails when impd refuses the removal', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });

  const sendStrangerRequest = (request: Request) => host.impd.api.app.handle(request);

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: sendStrangerRequest,
  });

  await expect(removeImpIfPresent(stranger, 'e2e-x-dev')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('#removeImageIfPresent removes the template it names', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();
  const ubuntu = await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });

  await host.client.templates.create({ imp: 'e2e-x-dev', name: 'e2e-x-golden', waitSeconds: 25 });

  await removeImageIfPresent(host.client, 'e2e-x-golden');

  const images = await host.client.images.list();

  expect(images.map((image) => image.name)).toStrictEqual([ubuntu.name]);
});

test('#removeImageIfPresent passes over an image that is already gone', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await expect(removeImageIfPresent(host.client, 'e2e-x-golden')).toResolve();
});

test('#removeImageIfPresent fails while an imp boots the image', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });

  await host.client.templates.create({ imp: 'e2e-x-dev', name: 'e2e-x-golden', waitSeconds: 25 });

  await createReadyImp(host.client, { name: 'e2e-x-copy', image: 'e2e-x-golden' });

  await expect(removeImageIfPresent(host.client, 'e2e-x-golden')).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#removeTokenIfPresent removes the token it names', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.tokens.create({ name: 'e2e-x-reader', scope: 'read' });

  await removeTokenIfPresent(host.client, 'e2e-x-reader');

  const tokens = await host.client.tokens.list();

  expect(tokens).toBeEmpty();
});

test('#removeTokenIfPresent passes over a token that is already gone', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await expect(removeTokenIfPresent(host.client, 'e2e-x-reader')).toResolve();
});

test('#removeTokenIfPresent fails when impd refuses the removal', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.tokens.create({ name: 'e2e-x-reader', scope: 'read' });

  const sendStrangerRequest = (request: Request) => host.impd.api.app.handle(request);

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: sendStrangerRequest,
  });

  await expect(removeTokenIfPresent(stranger, 'e2e-x-reader')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('#removeSecretIfPresent removes the secret it names, and its grants', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'e2e-x-dev' });

  await host.client.secrets.add({ name: 'e2e-x-gh', kind: 'github', value: 'ghp_e2e' });
  await host.client.grants.add({ name: 'e2e-x-dev', secret: 'e2e-x-gh' });

  await removeSecretIfPresent(host.client, 'e2e-x-gh');

  const secrets = await host.client.secrets.list();
  const grants = await host.client.grants.listNames({ name: 'e2e-x-dev' });

  expect(secrets).toBeEmpty();
  expect(grants).toBeEmpty();
});

test('#removeSecretIfPresent passes over a secret that is already gone', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await expect(removeSecretIfPresent(host.client, 'e2e-x-gh')).toResolve();
});

test('#removeSecretIfPresent fails when impd refuses the removal', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.secrets.add({ name: 'e2e-x-gh', kind: 'github', value: 'ghp_e2e' });

  const sendStrangerRequest = (request: Request) => host.impd.api.app.handle(request);

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: sendStrangerRequest,
  });

  await expect(removeSecretIfPresent(stranger, 'e2e-x-gh')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('#removeNetworkIfPresent removes the network it names', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.networks.create({ name: 'e2e-x-lab' });

  await removeNetworkIfPresent(host.client, 'e2e-x-lab');

  const networks = await host.client.networks.list();

  expect(networks).toBeEmpty();
});

test('#removeNetworkIfPresent passes over a network that is already gone', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await expect(removeNetworkIfPresent(host.client, 'e2e-x-lab')).toResolve();
});

test('#removeNetworkIfPresent fails when impd refuses the removal', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.networks.create({ name: 'e2e-x-lab' });

  const sendStrangerRequest = (request: Request) => host.impd.api.app.handle(request);

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: sendStrangerRequest,
  });

  await expect(removeNetworkIfPresent(stranger, 'e2e-x-lab')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('#removeOAuthClientIfPresent removes the OAuth client it names', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.auth.client.add({
    name: 'e2e-x-conn',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  });

  await removeOAuthClientIfPresent(host.client, 'e2e-x-conn');

  const clients = await host.client.auth.client.list();

  expect(clients).toBeEmpty();
});

test('#removeOAuthClientIfPresent passes over an OAuth client that is already gone', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await expect(removeOAuthClientIfPresent(host.client, 'e2e-x-conn')).toResolve();
});

test('#removeOAuthClientIfPresent fails when impd refuses the removal', async () => {
  const ctx = setupTest();

  const host = await ctx.startImpd();

  await host.client.auth.client.add({
    name: 'e2e-x-conn',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  });

  const sendStrangerRequest = (request: Request) => host.impd.api.app.handle(request);

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: sendStrangerRequest,
  });

  await expect(removeOAuthClientIfPresent(stranger, 'e2e-x-conn')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});
