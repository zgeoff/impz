import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import {
  buildImagePaths,
  buildMockNewImage,
  createHeldMove,
  createImage,
  createMoveHosts,
  createUbuntuImage,
  readCheckpointById,
} from '@impz/daemon/test-utils';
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

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

  const dataDir = harness.dataDir;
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
    dataDir,
    vmm: harness.fake,
    impd: harness.impd,
    createTestImage: harness.createTestImage,
  };
}

test('#resetBaseline removes the imps a journey named with its prefix, with their checkpoints', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });

  const checkpoint = await ctx.client.checkpoints.create({ name: 'e2e-x-dev', label: 'cp1' });
  const stored = await readCheckpointById(ctx.db, checkpoint.id);

  invariant(stored);

  const checkpointDisk = await ctx.storage.openPart(stored.storageKey, 'disk');
  const impsBefore = await ctx.client.imps.list();

  const hadCheckpointDisk = existsSync(checkpointDisk);

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });
  await runArtifactRetention(ctx);

  const imps = await ctx.client.imps.list();

  expect(impsBefore.map((row) => row.name)).toStrictEqual(['e2e-x-dev']);
  expect(hadCheckpointDisk).toBeTrue();
  expect(imps).toBeEmpty();
  expect(existsSync(checkpointDisk)).toBeFalse();
});

test('#resetBaseline removes the networks a journey named with its prefix', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'e2e-x-lab' });

  const before = await ctx.client.networks.list();

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const after = await ctx.client.networks.list();

  expect(before.map((network) => network.name)).toStrictEqual(['e2e-x-lab']);
  expect(after).toBeEmpty();
});

test('#resetBaseline removes the secrets a journey named with its prefix, and their grants to other imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'e2e-x-gh', kind: 'github', value: 'ghp_e2e' });
  await ctx.client.grants.add({ name: 'dev', secret: 'e2e-x-gh' });

  const secretsBefore = await ctx.client.secrets.list();
  const grantsBefore = await ctx.client.grants.listNames({ name: 'dev' });

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const secrets = await ctx.client.secrets.list();
  const grants = await ctx.client.grants.listNames({ name: 'dev' });

  expect(secretsBefore.map((secret) => secret.name)).toStrictEqual(['e2e-x-gh']);
  expect(grantsBefore).toStrictEqual(['e2e-x-gh']);
  expect(secrets).toBeEmpty();
  expect(grants).toBeEmpty();
});

test('#resetBaseline removes a prefixed imp together with the grants it holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_owner' });
  await ctx.client.grants.add({ name: 'e2e-x-dev', secret: 'gh' });

  const grantsBefore = await ctx.client.grants.listNames({ name: 'e2e-x-dev' });

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const secrets = await ctx.client.secrets.list();

  expect(grantsBefore).toStrictEqual(['gh']);
  expect(secrets.map((secret) => secret.imps)).toStrictEqual([[]]);
});

test('#resetBaseline removes the tokens a journey named with its prefix', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'e2e-x-reader', scope: 'read' });

  const before = await ctx.client.tokens.list();

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const after = await ctx.client.tokens.list();

  expect(before.map((token) => token.name)).toStrictEqual(['e2e-x-reader']);
  expect(after).toBeEmpty();
});

test('#resetBaseline removes the OAuth clients a journey named with its prefix', async () => {
  const ctx = await setupTest();

  await ctx.client.auth.client.add({
    name: 'e2e-x-conn',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  });

  const before = await ctx.client.auth.client.list();

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const after = await ctx.client.auth.client.list();

  expect(before.map((client) => client.name)).toStrictEqual(['e2e-x-conn']);
  expect(after).toBeEmpty();
});

test('#resetBaseline removes the images a journey named with its prefix, after the imps that boot them', async () => {
  const ctx = await setupTest();
  const ubuntu = await ctx.createTestImage('ubuntu');

  const prefixedImage = buildMockNewImage({ name: 'e2e-x-img', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, prefixedImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, prefixedImage);
  await createReadyImp(ctx.client, { name: 'e2e-x-dev', image: 'e2e-x-img' });

  const before = await ctx.client.images.list();

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const after = await ctx.client.images.list();

  expect(before.map((image) => image.name)).toIncludeSameMembers([ubuntu.name, 'e2e-x-img']);
  expect(after.map((image) => image.name)).toStrictEqual([ubuntu.name]);
});

test('#resetBaseline removes the templates a journey made from its imps', async () => {
  const ctx = await setupTest();
  const ubuntu = await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });

  await ctx.client.images.add({ imp: 'e2e-x-dev', name: 'e2e-x-golden' });

  const before = await ctx.client.images.list();

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const after = await ctx.client.images.list();

  expect(before.map((image) => image.name)).toIncludeSameMembers([ubuntu.name, 'e2e-x-golden']);
  expect(after.map((image) => image.name)).toStrictEqual([ubuntu.name]);
});

test('#resetBaseline removes the broker test upstreams file a journey wrote', async () => {
  const ctx = await setupTest();

  const upstreams = join(ctx.dataDir, 'broker-test-upstreams.json');

  await Bun.write(upstreams, '{"ca":"","upstreams":{}}');

  const hadUpstreams = existsSync(upstreams);

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  expect(hadUpstreams).toBeTrue();
  expect(existsSync(upstreams)).toBeFalse();
});

test('#resetBaseline removes what any of several prefixes names', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'e2e-x-lab' });
  await ctx.client.networks.create({ name: 'e2e-y-lab' });

  const before = await ctx.client.networks.list();

  await resetBaseline({
    client: ctx.client,
    prefixes: ['e2e-x-', 'e2e-y-'],
    dataDir: ctx.dataDir,
  });

  const after = await ctx.client.networks.list();

  expect(before.map((network) => network.name)).toIncludeSameMembers(['e2e-x-lab', 'e2e-y-lab']);
  expect(after).toBeEmpty();
});

test('#resetBaseline never removes what another owner named, a near-miss prefix included', async () => {
  const ctx = await setupTest();
  const ubuntu = await ctx.createTestImage('ubuntu');

  for (const name of ['e2e-tiny-0123abcd', 'e2e-xy-img']) {
    const image = buildMockNewImage({ name, sizeBytes: 6 });

    await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

    await createImage(ctx.db, image);
  }

  await createReadyImp(ctx.client, { name: 'e2e-y-dev', image: 'e2e-tiny-0123abcd' });
  await createReadyImp(ctx.client, { name: 'e2e-xy-dev' });

  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.create({ name: 'e2e-xy-lab' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_owner' });
  await ctx.client.secrets.add({ name: 'e2e-xy-gh', kind: 'github', value: 'ghp_near' });
  await ctx.client.tokens.create({ name: 'reader', scope: 'read' });
  await ctx.client.tokens.create({ name: 'e2e-xy-reader', scope: 'read' });

  for (const name of ['conn', 'e2e-xy-conn']) {
    await ctx.client.auth.client.add({
      name,
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    });
  }

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const imps = await ctx.client.imps.list();
  const images = await ctx.client.images.list();
  const networks = await ctx.client.networks.list();
  const secrets = await ctx.client.secrets.list();
  const tokens = await ctx.client.tokens.list();
  const clients = await ctx.client.auth.client.list();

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
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'e2e-x-img', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev', image: 'e2e-x-img' });

  await expect(
    resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('#resetBaseline ends the open move of an imp, then removes the imp', async () => {
  const ctx = await setupTest();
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
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.vmm.queue('boot', 'fail');

  await expect(createReadyImp(ctx.client, { name: 'e2e-x-dev' })).rejects.toMatchObject({
    code: 'CREATE_FAILED',
  });

  const before = await ctx.client.imps.list();

  await resetBaseline({ client: ctx.client, prefixes: ['e2e-x-'], dataDir: ctx.dataDir });

  const after = await ctx.client.imps.list();

  expect(before.map((imp) => [imp.name, imp.state])).toStrictEqual([['e2e-x-dev', 'error']]);
  expect(after).toBeEmpty();
});

test('#removeImpIfPresent removes the imp it names', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });
  await removeImpIfPresent(ctx.client, 'e2e-x-dev');

  const imps = await ctx.client.imps.list();

  expect(imps).toBeEmpty();
});

test('#removeImpIfPresent passes over an imp that is already gone', async () => {
  const ctx = await setupTest();

  await expect(removeImpIfPresent(ctx.client, 'e2e-x-dev')).toResolve();
});

test('#removeImpIfPresent ends the open move of an imp, then removes the imp', async () => {
  const ctx = await setupTest();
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
  const ctx = await setupTest();

  const asked = Promise.withResolvers<void>();
  const refusedAbort = Promise.withResolvers<void>();

  const hosts = await createMoveHosts(ctx.stack, {
    targetHook: async (request, forward) => {
      if (new URL(request.url).pathname === '/move/accept') {
        asked.resolve();

        await refusedAbort.promise;
      }

      return forward(request);
    },
  });

  const target = hosts.target;

  const client = createImpClient({
    url: 'http://impd.test',
    token: TEST_TOKEN,
    fetch: async (request: Request) => {
      const response = await target.impd.api.app.handle(request);

      if (new URL(request.url).pathname.endsWith('/abort')) {
        refusedAbort.resolve();
      }

      return response;
    },
  });

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'e2e-x-dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'e2e-x-dev' });

  const moving = hosts.runMove('e2e-x-dev');

  await asked.promise;
  await removeImpIfPresent(client, 'e2e-x-dev');

  const [sent, imps, open] = await Promise.all([moving, client.imps.list(), client.moves.list()]);

  expect({ sent, imps, open }).toStrictEqual({
    sent: { ticket: expect.any(String) },
    imps: [],
    open: [],
  });
});

test('#removeImpIfPresent gives up a move that a target still fetches before it has the imp', async () => {
  const ctx = await setupTest();

  const fetching = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();

  const hosts = await createMoveHosts(ctx.stack, {
    targetHook: async (request, forward) => {
      if (new URL(request.url).pathname === '/move/set/index') {
        fetching.resolve();

        await aborted.promise;
      }

      return forward(request);
    },
  });

  const target = hosts.target;

  const client = createImpClient({
    url: 'http://impd.test',
    token: TEST_TOKEN,
    fetch: async (request: Request) => {
      const response = await target.impd.api.app.handle(request);

      if (new URL(request.url).pathname.endsWith('/abort')) {
        aborted.resolve();
      }

      return response;
    },
  });

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'e2e-x-dev', image: 'ubuntu' });

  await hosts.source.client.imps.stop({ name: 'e2e-x-dev' });

  const moving = Promise.allSettled([hosts.runMove('e2e-x-dev')]);

  await fetching.promise;
  await removeImpIfPresent(client, 'e2e-x-dev');

  const [[sent], imps, open] = await Promise.all([moving, client.imps.list(), client.moves.list()]);

  expect({ sent: sent.status, imps, open }).toStrictEqual({
    sent: 'rejected',
    imps: [],
    open: [],
  });
});

test('#removeImpIfPresent fails when impd refuses the removal', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });

  const sendStrangerRequest = (request: Request) => ctx.impd.api.app.handle(request);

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
  const ctx = await setupTest();
  const ubuntu = await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });

  await ctx.client.images.add({ imp: 'e2e-x-dev', name: 'e2e-x-golden' });

  await removeImageIfPresent(ctx.client, 'e2e-x-golden');

  const images = await ctx.client.images.list();

  expect(images.map((image) => image.name)).toStrictEqual([ubuntu.name]);
});

test('#removeImageIfPresent passes over an image that is already gone', async () => {
  const ctx = await setupTest();

  await expect(removeImageIfPresent(ctx.client, 'e2e-x-golden')).toResolve();
});

test('#removeImageIfPresent fails while an imp boots the image', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });

  await ctx.client.images.add({ imp: 'e2e-x-dev', name: 'e2e-x-golden' });

  await createReadyImp(ctx.client, { name: 'e2e-x-copy', image: 'e2e-x-golden' });

  await expect(removeImageIfPresent(ctx.client, 'e2e-x-golden')).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#removeTokenIfPresent removes the token it names', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'e2e-x-reader', scope: 'read' });

  await removeTokenIfPresent(ctx.client, 'e2e-x-reader');

  const tokens = await ctx.client.tokens.list();

  expect(tokens).toBeEmpty();
});

test('#removeTokenIfPresent passes over a token that is already gone', async () => {
  const ctx = await setupTest();

  await expect(removeTokenIfPresent(ctx.client, 'e2e-x-reader')).toResolve();
});

test('#removeTokenIfPresent fails when impd refuses the removal', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'e2e-x-reader', scope: 'read' });

  const sendStrangerRequest = (request: Request) => ctx.impd.api.app.handle(request);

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
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'e2e-x-dev' });

  await ctx.client.secrets.add({ name: 'e2e-x-gh', kind: 'github', value: 'ghp_e2e' });
  await ctx.client.grants.add({ name: 'e2e-x-dev', secret: 'e2e-x-gh' });

  await removeSecretIfPresent(ctx.client, 'e2e-x-gh');

  const secrets = await ctx.client.secrets.list();
  const grants = await ctx.client.grants.listNames({ name: 'e2e-x-dev' });

  expect(secrets).toBeEmpty();
  expect(grants).toBeEmpty();
});

test('#removeSecretIfPresent passes over a secret that is already gone', async () => {
  const ctx = await setupTest();

  await expect(removeSecretIfPresent(ctx.client, 'e2e-x-gh')).toResolve();
});

test('#removeSecretIfPresent fails when impd refuses the removal', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'e2e-x-gh', kind: 'github', value: 'ghp_e2e' });

  const sendStrangerRequest = (request: Request) => ctx.impd.api.app.handle(request);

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
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'e2e-x-lab' });

  await removeNetworkIfPresent(ctx.client, 'e2e-x-lab');

  const networks = await ctx.client.networks.list();

  expect(networks).toBeEmpty();
});

test('#removeNetworkIfPresent passes over a network that is already gone', async () => {
  const ctx = await setupTest();

  await expect(removeNetworkIfPresent(ctx.client, 'e2e-x-lab')).toResolve();
});

test('#removeNetworkIfPresent fails when impd refuses the removal', async () => {
  const ctx = await setupTest();

  await ctx.client.networks.create({ name: 'e2e-x-lab' });

  const sendStrangerRequest = (request: Request) => ctx.impd.api.app.handle(request);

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
  const ctx = await setupTest();

  await ctx.client.auth.client.add({
    name: 'e2e-x-conn',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  });

  await removeOAuthClientIfPresent(ctx.client, 'e2e-x-conn');

  const clients = await ctx.client.auth.client.list();

  expect(clients).toBeEmpty();
});

test('#removeOAuthClientIfPresent passes over an OAuth client that is already gone', async () => {
  const ctx = await setupTest();

  await expect(removeOAuthClientIfPresent(ctx.client, 'e2e-x-conn')).toResolve();
});

test('#removeOAuthClientIfPresent fails when impd refuses the removal', async () => {
  const ctx = await setupTest();

  await ctx.client.auth.client.add({
    name: 'e2e-x-conn',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  });

  const sendStrangerRequest = (request: Request) => ctx.impd.api.app.handle(request);

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: sendStrangerRequest,
  });

  await expect(removeOAuthClientIfPresent(stranger, 'e2e-x-conn')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});
