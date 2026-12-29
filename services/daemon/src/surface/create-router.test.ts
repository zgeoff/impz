import { expect, onTestFinished, test } from 'bun:test';
import { callerContract, collectProcedureAccess, findOnlySchema, procedureOwners } from '@impz/api';
import type { ApiCall, ImpEvent, Scope } from '@impz/api';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import { createImpClient, waitForOperation } from '@impz/client';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { Procedure, call as callProcedure, walkProcedureContractsSync } from '@orpc/server';
import { isRecord } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readHostIdentity } from '../impd/create-parts';
import { PEER_HEADER } from '../network/proxy/forwarded-peers';
import { createImage } from '../platform/db/create-image';
import { readImpByName } from '../platform/db/list-imps';
import { writeAuditEntry } from '../platform/db/write-audit-entry';
import { generateEd25519Key } from '../platform/ssh/generate-ed25519-key';
import { runWhois } from '../services/access/auth/create-tailnet-identities';
import { listApiCalls, writeApiCall } from '../services/access/storage/list-api-calls';
import { removeTokenRecord } from '../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildRemovedAfterAccessPrincipal } from '../test-utils/identity/build-removed-after-access-principal';
import { buildMockNewImage } from '../test-utils/imps/build-mock-new-image';
import { buildStubTailscale } from '../test-utils/network/build-stub-tailscale';
import { buildMockNewApiCall } from '../test-utils/platform/build-mock-new-api-call';
import { buildMockNewAuditEntry } from '../test-utils/platform/build-mock-new-audit-entry';
import { tryExecSocket, tryTunnelSocket } from '../test-utils/surface/try-exec-socket';
import { buildStubExecGuest } from '../test-utils/vm/build-stub-exec-guest';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { startStubExecAgent } from '../test-utils/vm/start-stub-exec-agent';
import { buildImagePaths } from '../vm/storage/build-imp-paths';
import { PROCEDURE_ACCESS } from './procedure-access';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const tailscale = buildStubTailscale();

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    boundaries: { whois: (address) => runWhois(address, tailscale.run) },
  });

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  const nextKeyAt = new Date(Date.now() + 3_600_000);

  const buildInputs = (
    operationID: string,
    fingerprint: string,
  ): Readonly<Record<string, unknown>> => {
    const examples: Record<string, unknown> = {
      name: 'plot-7',
      path: 'notes.txt',
      content: 'x',
      seconds: 30,
      label: 'ci',
      ttlSeconds: 60,
    };

    const schemas = new Map<string, unknown>();

    walkProcedureContractsSync(callerContract, (contract, segments) => {
      const path = segments.join('.');

      schemas.set(path, findOnlySchema(contract['~orpc'].inputSchemas, path));
    });

    const paths = Object.keys(procedureOwners).filter(
      (path) => PROCEDURE_ACCESS[path]?.scope !== 'read',
    );

    const partInputs = Object.fromEntries(
      paths.map((path) => {
        const schema = schemas.get(path);

        invariant(schema instanceof z.ZodObject, `Provide an input for ${path}`);

        const required = Object.entries(schema.shape).filter(
          ([, field]) => field instanceof z.ZodType && !field.safeParse(undefined).success,
        );

        const input = Object.fromEntries(required.map(([key]) => [key, examples[key]]));

        invariant(schema.safeParse(input).success, `Provide an input for ${path}`);

        return [path, input];
      }),
    );

    return {
      'imps.create': { name: 'plot-8', image: 'base', project: 'shop', labels: { tier: 'web' } },
      'imps.remove': { name: 'plot-7' },
      'imps.start': { name: 'plot-7' },
      'imps.stop': { name: 'plot-7' },
      'imps.sleep': { name: 'plot-7' },
      'imps.wake': { name: 'plot-7' },
      ...partInputs,
      'imps.resizeDisk': { name: 'plot-7', diskMib: 4096 },
      'imps.setPolicy': { name: 'plot-7', policy: { mode: 'open', allow: [] } },
      'imps.unexpose': { name: 'plot-7' },
      'imps.fork': { source: 'plot-7', name: 'plot-9', project: 'shop', labels: { tier: 'web' } },
      'imps.update': { name: 'plot-7', cpuWeight: 200, project: 'shop', labels: { tier: 'web' } },
      'operations.cancel': { id: operationID },
      'moves.abort': { name: 'plot-7' },
      'checkpoints.create': { name: 'plot-7', label: 'before' },
      'checkpoints.restore': { name: 'plot-7', checkpoint: 'before' },
      'checkpoints.remove': { name: 'plot-7', checkpoint: 'before' },
      'checkpoints.pin': { name: 'plot-7', checkpoint: 'before' },
      'checkpoints.unpin': { name: 'plot-7', checkpoint: 'before' },
      'images.remove': { name: 'spare' },
      'images.pin': { name: 'spare' },
      'images.unpin': { name: 'spare' },
      'images.alias': { alias: 'agent', image: 'spare' },
      'images.unalias': { alias: 'agent' },
      'sessions.kill': { name: 'plot-7', session: 'main' },
      'sessions.readLog': {
        name: 'plot-7',
        session: 'main',
        executionGeneration: '0'.repeat(32),
        from: 0,
      },
      'sessions.removeLog': { name: 'plot-7' },
      'services.add': {
        name: 'plot-7',
        service: { name: 'db', argv: ['postgres'] },
      },
      'services.remove': { name: 'plot-7', service: 'db' },
      'services.restart': { name: 'plot-7', service: 'db' },
      'services.logs': { name: 'plot-7', service: 'db' },
      'secrets.add': { name: 'npm', kind: 'npm', value: 'sk-synthetic-9h-1' },
      'secrets.remove': { name: 'gh' },
      'networks.create': { name: 'lab-2' },
      'networks.remove': { name: 'lab' },
      'networks.join': { network: 'lab', name: 'plot-7' },
      'networks.leave': { network: 'lab', name: 'plot-7' },
      'grants.add': { name: 'plot-7', secret: 'gh' },
      'grants.remove': { name: 'plot-7', secret: 'gh' },
      'system.gc': { dryRun: true },
      'system.copyDatabase': { name: 'copy-1' },
      'identity.stageKey': { at: nextKeyAt },
      'auth.client.list': undefined,
      'auth.client.add': {
        name: 'agent-app',
        redirectUris: ['https://app.example.test/cb'],
      },
      'auth.client.update': {
        client: 'seed-app',
        redirectUris: ['https://app.example.test/cb'],
      },
      'auth.client.remove': { client: 'seed-app' },
      'auth.grant.list': undefined,
      'auth.grant.remove': { id: 'grant-1' },
      'auth.passkey.list': undefined,
      'auth.passkey.enroll': undefined,
      'auth.passkey.remove': { id: 'passkey-1' },
      'auth.passkey.reset': undefined,
      'tokens.list': undefined,
      'tokens.create': { name: 'fresh', scope: 'read' },
      'tokens.update': { name: 'victim', grantable: ['gh'] },
      'tokens.remove': { name: 'victim' },
      'tokens.addKey': { name: 'victim', key: generateEd25519Key().public },
      'tokens.removeKey': { name: 'keyed', fingerprint },
      'hosts.trust': { name: 'cobalt', key: buildMockHostKey() },
      'hosts.untrust': { name: 'cobalt' },
    };
  };

  return {
    buildInputs,
    createTestImage: harness.createTestImage,
    db: harness.db,
    dataDir: harness.dataDir,
    impd: harness.impd,
    stack,
    port: new URL(harness.url).port,
    sendToImpd,
    client: createImpClient({ url: 'http://impd.test', token: TEST_TOKEN, fetch: sendToImpd }),
    tailscale,

    // a client whose calls the wake proxy hands over from a tailnet address, with no token
    connectFrom: (address: string) =>
      createImpClient({
        url: harness.url,
        fetch: (request: Request) => {
          const handed = new Request(request);

          handed.headers.set(PEER_HEADER, harness.impd.peers.register(address));

          return fetch(handed);
        },
      }),
  };
}

test('#imps.setPolicy refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const setting = ctx.client.imps.setPolicy({
    name: 'imp-build-x',
    policy: { mode: 'open', allow: [] },
  });

  await expect(setting).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('it refuses exec tickets and file calls on an image builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const outcomes = await Promise.allSettled([
    ctx.client.exec.ticket({ name: 'imp-build-x' }),
    ctx.client.files.write({ name: 'imp-build-x', path: 'note', content: 'text' }),
    ctx.client.files.remove({ name: 'imp-build-x', path: 'note' }),
  ]);

  const refusal = {
    status: 'rejected',
    reason: {
      code: 'PRECONDITION_FAILED',
      message:
        'imp-build-x is an image builder that impd made for one build; only remove reaches it',
    },
  };

  expect(outcomes).toMatchObject([refusal, refusal, refusal]);
});

test('#imps.fork refuses a builder as its source', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const forking = ctx.client.imps.fork({ source: 'imp-build-x', name: 'copy' });

  await expect(forking).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('#imps.stop refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const stopping = ctx.client.imps.stop({ name: 'imp-build-x' });

  await expect(stopping).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('#checkpoints.create refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const checkpointing = ctx.client.checkpoints.create({ name: 'imp-build-x' });

  await expect(checkpointing).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('#images.add refuses a template of a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const adding = ctx.client.images.add({ imp: 'imp-build-x', name: 'tpl' });

  await expect(adding).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('#moves.send refuses a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const sending = ctx.client.moves.send({ name: 'imp-build-x', to: 'cobalt' });

  await expect(sending).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('#imps.list leaves out a builder unless the caller asks for builders', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const listed = await ctx.client.imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['dev']);
});

test('#imps.list lists a builder when the caller asks for builders', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const all = await ctx.client.imps.list({ builders: true });

  expect(all.map((imp) => [imp.name, imp.kind])).toStrictEqual([
    ['dev', 'user'],
    ['imp-build-x', 'builder'],
  ]);
});

test('#imps.get shows a builder by its name as a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const info = await ctx.client.imps.get({ name: 'imp-build-x' });

  expect(info.kind).toBe('builder');
});

test('#imps.remove removes a builder', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });
  await ctx.client.imps.remove({ name: 'imp-build-x' });

  const gone = await readImpByName(ctx.db, 'imp-build-x');

  expect(gone).toBeUndefined();
});

test('#imps.remove refuses the id of an imp that a new imp under the name replaced, and keeps the new imp', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  const first = await createReadyImp(ctx.client, { name: 'scratch', image: 'base' });

  await ctx.client.imps.remove({ name: 'scratch' });

  const second = await createReadyImp(ctx.client, { name: 'scratch', image: 'base' });

  await expect(ctx.client.imps.remove({ name: 'scratch', id: first.id })).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'imp', name: 'scratch', reason: 'id_changed' },
  });

  const kept = await readImpByName(ctx.db, 'scratch');

  expect(kept?.id).toBe(second.id);
});

test('#imps.remove removes the imp whose id the call names', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  const created = await createReadyImp(ctx.client, { name: 'scratch', image: 'base' });

  await ctx.client.imps.remove({ name: 'scratch', id: created.id });

  const gone = await readImpByName(ctx.db, 'scratch');

  expect(gone).toBeUndefined();
});

test('#imps.create makes the caller the owner, with no project and no labels', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp).toMatchObject({
    owner: { iss: readHostIdentity(ctx.dataDir).issuer, sub: 'token:root' },
    project: null,
    labels: {},
  });
});

test('#imps.create gives the imp of a tagged node with no stable ID no owner', async () => {
  updateEnv('IMP_TAILNET_IDENTITIES', '[{"match":"tag:ci","scope":"manage"}]');

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', {
    node: 'runner',
    login: null,
    tags: ['tag:ci'],
    stableId: null,
  });

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.connectFrom('100.101.102.103'), { name: 'dev', image: 'base' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.owner).toBeNull();
});

test('#imps.create makes a tagged node with a stable ID the owner by its node ID', async () => {
  updateEnv('IMP_TAILNET_IDENTITIES', '[{"match":"tag:ci","scope":"manage"}]');

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', {
    node: 'runner',
    login: null,
    tags: ['tag:ci'],
    stableId: '42',
  });

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.connectFrom('100.101.102.103'), { name: 'dev', image: 'base' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.owner).toStrictEqual({
    iss: readHostIdentity(ctx.dataDir).issuer,
    sub: 'tailnet-node:42',
  });
});

test('#imps.fork makes the caller the owner of the fork', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const imp = await readImpByName(ctx.db, 'copy');

  expect(imp).toMatchObject({
    owner: { iss: readHostIdentity(ctx.dataDir).issuer, sub: 'token:root' },
  });
});

test('#imps.stop records the imp’s ID in the audit log', async () => {
  const ctx = await setupTest();

  await Bun.write(buildImagePaths(ctx.dataDir, 'sha256:base').rootfs, 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base', sizeBytes: 6 }),
  );

  const created = await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  await ctx.client.imps.stop({ name: 'dev' });

  const row = await waitFor(async () => {
    const found = await ctx.db
      .selectFrom('api_audit')
      .selectAll()
      .where('procedure', '=', 'imps.stop')
      .executeTakeFirst();

    expect(found).toBeDefined();

    return found;
  });

  expect(row).toMatchObject({ imp_name: 'dev', imp_id: created.id, imp_project: null });
});

test('it refuses every procedure to a token whose scope is below what it needs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await createReadyImp(ctx.client, { name: 'plot-7' });

  const inputs = ctx.buildInputs(target.id, 'example');
  const scopes: readonly Scope[] = ['read', 'exec', 'manage'];

  const clients = await Promise.all(
    scopes.map(async (scope) => {
      const made = await ctx.client.tokens.create({ name: `scope-${scope}`, scope });

      return createImpClient({
        url: 'http://impd.test',
        token: made.secret,
        fetch: ctx.sendToImpd,
      });
    }),
  );

  const cases = Object.entries(PROCEDURE_ACCESS).flatMap(([path, access]) =>
    scopes.slice(0, scopes.indexOf(access.scope)).map((scope) => ({ path, scope })),
  );

  const outcomes = await Promise.allSettled(
    cases.map(async (entry) => {
      const procedure = z
        .function()
        .parse(
          entry.path
            .split('.')
            .reduce<unknown>(
              (node, key) => Reflect.get(new Object(node), key),
              clients[scopes.indexOf(entry.scope)],
            ),
        );

      const answer: unknown = await Reflect.apply(procedure, undefined, [
        Object.hasOwn(inputs, entry.path) ? inputs[entry.path] : {},
      ]);

      return answer;
    }),
  );

  expect(cases.length).toBeGreaterThan(30);

  expect(cases.map((entry, index) => [entry.path, entry.scope, outcomes[index]])).toMatchObject(
    cases.map((entry) => [
      entry.path,
      entry.scope,
      { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    ]),
  );
});

test('it refuses every host-wide procedure to a manage token limited to some imps', async () => {
  const ctx = await setupTest();

  const made = await ctx.client.tokens.create({
    name: 'limited',
    scope: 'manage',
    imps: ['dev-*'],
  });

  const limited = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const inputs = ctx.buildInputs('none', 'example');

  const hostPaths = Object.entries(PROCEDURE_ACCESS)
    .filter(([, access]) => access.on === 'host')
    .map(([path]) => path);

  const outcomes = await Promise.allSettled(
    hostPaths.map(async (path) => {
      const procedure = z
        .function()
        .parse(
          path
            .split('.')
            .reduce<unknown>((node, key) => Reflect.get(new Object(node), key), limited),
        );

      const answer: unknown = await Reflect.apply(procedure, undefined, [
        Object.hasOwn(inputs, path) ? inputs[path] : {},
      ]);

      return answer;
    }),
  );

  expect(hostPaths).toContain('secrets.add');

  expect(hostPaths.map((path, index) => [path, outcomes[index]])).toMatchObject(
    hostPaths.map((path) => [path, { status: 'rejected', reason: { code: 'FORBIDDEN' } }]),
  );
});

test('it answers a create with the token and a secret in the token format', async () => {
  const ctx = await setupTest();

  const made: unknown = await ctx.client.tokens.create({
    name: 'ci',
    scope: 'exec',
    imps: ['dev-*'],
  });

  expect(made).toStrictEqual({
    secret: expect.stringMatching(/^imp_[\w-]{16}\.[\w-]{43}$/u),
    token: {
      name: 'ci',
      scope: 'exec',
      imps: ['dev-*'],
      sshKeys: [],
      grantable: [],
      staleGrantable: [],
      imageRefPrefix: null,
      createdAt: expect.any(Date),
    },
  });
});

test('it lists a token without its secret', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec', imps: ['dev-*'] });
  const listed = await ctx.client.tokens.list();

  expect(listed).toStrictEqual([made.token]);
  expect(JSON.stringify(listed)).not.toContain(made.secret.split('.')[1]);
});

test('it tells a token who it is', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec', imps: ['dev-*'] });

  const ci = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const identity = await ci.tokens.whoami();

  expect(identity).toStrictEqual({
    kind: 'token',
    name: 'ci',
    scope: 'exec',
    imps: ['dev-*'],
    grantable: [],
    imageRefPrefix: null,
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
  });
});

test('it refuses a token with the name of another with a conflict', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  await expect(ctx.client.tokens.create({ name: 'ci', scope: 'read' })).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('it refuses a token named root with a conflict', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.tokens.create({ name: 'root', scope: 'read' })).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('it refuses a removed token', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const ci = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await ctx.client.tokens.remove({ name: 'ci' });

  await expect(ci.system.info()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

test('it lists no token once the only one is removed', async () => {
  const ctx = await setupTest();

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });
  await ctx.client.tokens.remove({ name: 'ci' });

  const left = await ctx.client.tokens.list();

  expect(left).toStrictEqual([]);
});

test('it lists a token limited to dev-* only its imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const imps = await dev.imps.list();

  expect(imps.map((imp) => imp.name)).toStrictEqual(['dev-a']);
});

test('it lists a token limited to dev-* a secret’s grants on its imps only', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.client.grants.add({ name: 'dev-a', secret: 'gh' });
  await ctx.client.grants.add({ name: 'prod', secret: 'gh' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const secrets = await dev.secrets.list();

  expect(secrets.map((secret) => secret.imps)).toStrictEqual([['dev-a']]);
});

test('it refuses a token limited to dev-* a stop of another imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(dev.imps.stop({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it refuses a token limited to dev-* a create that leaves the name to impd', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(createReadyImp(dev, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('it refuses a token limited to dev-* a create of an imp outside its pattern', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(createReadyImp(dev, { name: 'prod-2' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('it refuses a token limited to dev-* a create that puts the imp on a network', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.networks.create({ name: 'lab' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(createReadyImp(dev, { name: 'dev-a', networks: ['lab'] })).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'token dev is limited to some imps, so it cannot put an imp on a network',
  });
});

test('it lets a manage token with every imp create an imp on a network', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.networks.create({ name: 'lab' });

  const made = await ctx.client.tokens.create({ name: 'ops', scope: 'manage' });

  const ops = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await createReadyImp(ops, { name: 'dev-a', networks: ['lab'] });

  const networks = await ctx.client.networks.list();

  expect(networks).toStrictEqual([
    { name: 'lab', imps: ['dev-a'], createdAt: expect.toBeValidDate() },
  ]);
});

test('it refuses a token limited to dev-* a grant of a host secret', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(dev.grants.add({ name: 'dev-a', secret: 'gh' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('it fails a token limited to dev-* another imp’s audit events as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(dev.audit.list({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it fails a token limited to dev-* another imp’s API calls as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(dev.audit.calls({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it fails a token limited to dev-* another imp’s refused broker requests as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(dev.audit.refused({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it lists a token limited to dev-* the API calls of the imp it names and none of a project imp of that name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({ impName: 'dev-a', impProject: 'shop', procedure: 'imps.shop-only' }),
  );

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const calls = await dev.audit.calls({ name: 'dev-a' });

  expect(calls.map((call) => call.procedure)).not.toContain('imps.shop-only');
});

test('it lists a token limited to dev-* only the refused broker requests of its imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const devA = await createReadyImp(ctx.client, { name: 'dev-a' });
  const prod = await createReadyImp(ctx.client, { name: 'prod' });

  await writeAuditEntry(
    ctx.db,
    buildMockNewAuditEntry({
      impId: devA.id,
      impName: 'dev-a',
      secretName: null,
      path: null,
      status: 403,
      reason: 'egress-policy',
    }),
    null,
  );

  await writeAuditEntry(
    ctx.db,
    buildMockNewAuditEntry({
      impId: prod.id,
      impName: 'prod',
      secretName: null,
      path: null,
      status: 403,
      reason: 'egress-policy',
    }),
    null,
  );

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const seen = await dev.audit.refused({});

  expect(seen.map((entry) => entry.imp)).toStrictEqual(['dev-a']);
});

test('it lists a token limited to dev-* only the API calls on its imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await dev.imps.stop({ name: 'dev-a' });

  const calls = await waitFor(async () => {
    const listed = await listApiCalls(ctx.db, null, 100, null);

    expect(listed).toPartiallyContain({ procedure: 'imps.stop', actorName: 'dev' });

    return listed;
  });

  const seen = await dev.audit.calls({});

  expect(calls).toSatisfyAny((call: Readonly<ApiCall>) => call.imp === undefined);
  expect(seen).toSatisfyAll((call: Readonly<ApiCall>) => call.imp?.startsWith('dev-') === true);

  expect(seen).toPartiallyContain({
    procedure: 'imps.stop',
    outcome: 'ok',
    actor: 'token',
    actorName: 'dev',
    imp: 'dev-a',
  });
});

test('it refuses a token limited to dev-* an imp from another imp’s template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.images.add({ imp: 'prod', name: 'prod-tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(createReadyImp(dev, { name: 'dev-copy', image: 'prod-tpl' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('it lets a token limited to dev-* make an imp from its own imp’s template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-src' });

  await ctx.client.images.add({ imp: 'dev-src', name: 'dev-tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const allowed = await createReadyImp(dev, { name: 'dev-copy', image: 'dev-tpl' });

  expect(allowed.image).toBe('dev-tpl');
});

test('it names in each template’s audit row the imp whose disk it copied', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });
  await createReadyImp(ctx.client, { name: 'dev-src' });

  await ctx.client.images.add({ imp: 'prod', name: 'prod-tpl' });
  await ctx.client.images.add({ imp: 'dev-src', name: 'dev-tpl' });

  const adds = await waitFor(async () => {
    const calls = await listApiCalls(ctx.db, null, 100, null);

    const found = calls.filter((call) => call.procedure === 'images.add');

    expect(found).toHaveLength(2);

    return found;
  });

  expect(adds.map((call) => call.imp)).toIncludeSameMembers(['dev-src', 'prod']);
});

test('it streams a limited token the events of its imps only', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const stream = await dev.events.stream(undefined, { signal: controller.signal });

  const seen: ImpEvent[] = [];

  const reading = Array.fromAsync(stream, (event) => {
    seen.push(event);

    return event;
  });

  await ctx.client.imps.stop({ name: 'prod' });
  await ctx.client.imps.stop({ name: 'dev-a' });

  await waitFor(() => {
    expect(seen).toSatisfyAny(
      (event: Readonly<ImpEvent>) =>
        event.ev === 'ImpChanged' && event.imp.name === 'dev-a' && event.imp.state === 'stopped',
    );
  });

  controller.abort();

  await reading;

  expect(seen[0]).toMatchObject({ ev: 'ImpAdded', imp: { name: 'dev-a' } });

  expect(seen).toSatisfyAll(
    (event: Readonly<ImpEvent>) => !JSON.stringify(event).includes('"prod"'),
  );
});

test('it refuses an exec socket to a read token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read' });

  const outcome = await tryExecSocket(ctx.port, '', 'dev-a', {
    authorization: `Bearer ${made.secret}`,
  });

  expect(JSON.parse(outcome)).toMatchObject({ type: 'error', code: 'FORBIDDEN' });
});

test('it refuses an exec socket to an exec token for dev-* on another imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'exec', imps: ['dev-*'] });

  const outcome = await tryExecSocket(ctx.port, '', 'prod', {
    authorization: `Bearer ${made.secret}`,
  });

  expect(JSON.parse(outcome)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

test('it refuses a tunnel to an exec token for dev-* on another imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'exec', imps: ['dev-*'] });

  const outcome = await tryTunnelSocket(
    ctx.port,
    '',
    { authorization: `Bearer ${made.secret}` },
    'prod',
  );

  expect(JSON.parse(outcome)).toMatchObject({ type: 'error', code: 'FORBIDDEN' });
});

test('it refuses an exec ticket to a read token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read' });

  const reader = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(reader.exec.ticket({ name: 'dev-a' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('it refuses an exec ticket to an exec token for dev-* on another imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'exec', imps: ['dev-*'] });

  const dev = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(dev.exec.ticket({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it opens nothing for a ticket once its token is removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const ci = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const issued = await ci.exec.ticket({ name: 'dev' });

  await ctx.client.tokens.remove({ name: 'ci' });

  const outcome = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(outcome).toBe('rejected');
});

test('it closes a token’s open sockets when the token is removed', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/tunnel`, {
    headers: { authorization: `Bearer ${made.secret}` },
  });

  onTestFinished(() => {
    socket.close();
  });

  const opened = Promise.withResolvers<undefined>();
  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('open', () => {
    opened.resolve(undefined);
  });

  socket.addEventListener('close', closed.resolve);

  await opened.promise;

  await ctx.client.tokens.remove({ name: 'ci' });

  const event = await closed.promise;

  // policy violation
  expect(event.code).toBe(1008);
});

test('it closes at once a socket that opens after its token is revoked', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const tokenId = /^imp_(?<id>[^.]+)\./v.exec(made.secret)?.groups?.['id'];

  invariant(tokenId !== undefined);

  ctx.impd.revocations.revoke(tokenId);

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/tunnel`, {
    headers: { authorization: `Bearer ${made.secret}` },
  });

  onTestFinished(() => {
    socket.close();
  });

  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('close', closed.resolve);

  const event = await closed.promise;

  expect(event.code).toBe(1008);
});

test('it refuses a token limited to no imps at all', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.client.tokens.create({ name: 'none', scope: 'read', imps: [] }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it refuses a loopback client that names a tailnet address itself', async () => {
  updateEnv(
    'IMP_TAILNET_IDENTITIES',
    '[{"match":"user:alice@example.com","scope":"exec","imps":["dev-*"]}]',
  );

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  const response = await fetch(`http://127.0.0.1:${ctx.port}/rpc/tokens/whoami`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PEER_HEADER]: '100.101.102.103',
      'x-forwarded-for': '100.101.102.103',
    },
  });

  expect(response.status).toBe(401);
});

test('it serves a tailnet identity through a peer handle the wake proxy registered', async () => {
  updateEnv(
    'IMP_TAILNET_IDENTITIES',
    '[{"match":"user:alice@example.com","scope":"exec","imps":["dev-*"]}]',
  );

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  const response = await fetch(`http://127.0.0.1:${ctx.port}/rpc/tokens/whoami`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PEER_HEADER]: ctx.impd.peers.register('100.101.102.103'),
    },
  });

  const body: unknown = await response.json();

  expect(response.status).toBe(200);

  expect(body).toMatchObject({
    json: { kind: 'tailnet', name: 'alice@example.com' },
  });
});

test('it refuses a tailnet identity an exec socket from a page on an imp’s port', async () => {
  updateEnv(
    'IMP_TAILNET_IDENTITIES',
    '[{"match":"user:alice@example.com","scope":"exec","imps":["dev-*"]}]',
  );

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const outcome = await tryExecSocket(ctx.port, '', 'dev-a', {
    [PEER_HEADER]: ctx.impd.peers.register('100.101.102.103'),
    origin: 'http://127.0.0.1:20000',
  });

  expect(outcome).toBe('rejected');
});

test('it refuses a tailnet identity a tunnel from a page on an imp’s port', async () => {
  updateEnv(
    'IMP_TAILNET_IDENTITIES',
    '[{"match":"user:alice@example.com","scope":"exec","imps":["dev-*"]}]',
  );

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const outcome = await tryTunnelSocket(
    ctx.port,
    '',
    {
      [PEER_HEADER]: ctx.impd.peers.register('100.101.102.103'),
      origin: 'http://127.0.0.1:20000',
    },
    'dev-a',
  );

  expect(outcome).toBe('rejected');
});

test('it opens an exec socket for a tailnet identity from impd’s own page', async () => {
  updateEnv(
    'IMP_TAILNET_IDENTITIES',
    '[{"match":"user:alice@example.com","scope":"exec","imps":["dev-*"]}]',
  );

  const ctx = await setupTest();

  ctx.tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev-a' });

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, created.id).vsockSocket,
    buildStubExecGuest(),
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const outcome = await tryExecSocket(ctx.port, '', 'dev-a', {
    [PEER_HEADER]: ctx.impd.peers.register('100.101.102.103'),
    origin: `http://127.0.0.1:${ctx.port}`,
  });

  expect(JSON.parse(outcome)).toMatchObject({ type: 'started' });
});

test('it refuses every procedure above read scope for a token removed after the access check, and changes nothing', async () => {
  const ctx = await setupTest();

  // This test proves that every writing procedure checks the credential somewhere before it
  // changes a row. It cannot tell where: a check at the handler's entry passes it too. The tests
  // of the transaction or the wait that owns each check prove its place.

  // Each procedure above read scope that this test cannot drive, with the test that covers it.
  const undriven: Readonly<Record<string, string>> = {
    // a test impd has no public domain, so imps.expose refuses before its write
    'imps.expose':
      'exposure-service.test.ts, #expose refuses a caller whose token was removed and leaves the imp as it was',

    // a test impd runs no backups, so these refuse before they take the backup lock
    'backups.run': 'backup-service.test.ts, #runBackup refuses a caller whose guard fails',
    'backups.restore': 'backup-service.test.ts, #restoreBackup refuses a caller whose guard fails',
    'backups.check': 'backup-service.test.ts, #checkBackups refuses a caller whose guard fails',

    // a test impd has no builder to prepare, so these never reach the guard that follows it
    'images.add': 'create-image-adds.test.ts, #addImage refuses a caller whose guard fails',
    'images.addStream': 'create-image-adds.test.ts, #addImage refuses a caller whose guard fails',
    'images.build':
      'create-image-builds.test.ts, #runImageBuild refuses a caller whose guard fails',
    'images.buildStream':
      'create-image-builds.test.ts, #runImageBuild refuses a caller whose guard fails',

    // a test impd seeds no oauth secret, and a refresh refuses any other kind before its check
    'secrets.refresh':
      'create-secret-store.test.ts, #refreshSecret refuses a caller whose credential went while it waited for the secret’s lock, and sends no refresh',

    // each needs a kept checkpoint or a move in progress before it reaches its write
    'checkpoints.unpinKept':
      'checkpoint-service.test.ts, #unpinKeptCheckpoint refuses a caller whose guard fails',
    'moves.send':
      'create-move-routes.test.ts, #moves.send over a set refuses a credential that was removed after the access check',
  };

  await ctx.createTestImage('base');
  await ctx.createTestImage('spare');
  await ctx.client.networks.create({ name: 'lab' });

  await ctx.client.auth.client.add({
    name: 'seed-app',
    redirectUris: ['https://seed.example.test/cb'],
  });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'github',
    value: 'sk-synthetic-9h-0',
  });

  const key = generateEd25519Key().public;

  await ctx.client.tokens.create({ name: 'victim', scope: 'read' });

  await ctx.client.tokens.create({
    name: 'keyed',
    scope: 'read',
    sshKeys: [key],
  });

  const creating = await ctx.client.imps.create({ name: 'plot-7', image: 'base' });

  await waitForOperation(ctx.client, creating.id);

  const [keyed] = await ctx.client.tokens
    .list()
    .then((tokens) => tokens.filter((token) => token.name === 'keyed'));

  const fingerprint = keyed?.sshKeys[0]?.fingerprint ?? '';
  const inputs = ctx.buildInputs(creating.id, fingerprint);

  const aboveRead = Object.entries(PROCEDURE_ACCESS)
    .filter(([, access]) => access.scope !== 'read')
    .map(([procedure]) => procedure);

  // a new procedure fails here until someone gives it an input or a place in the undriven list
  expect(
    aboveRead.filter((procedure) => !(procedure in inputs) && !(procedure in undriven)),
  ).toStrictEqual([]);

  // every table but the ones a refused call writes to by design: the audit rows, the event log and
  // the sessions
  const snapshot = (callerID: string) =>
    ctx.db.sqlite
      .query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all()
      .map((table) => (isRecord(table) ? String(table['name']) : ''))
      .filter(
        (name) => !['api_audit', 'broker_audit', 'event_log', 'events', 'session'].includes(name),
      )
      .map((name) => ({
        table: name,
        rows: ctx.db.sqlite
          .query(`SELECT * FROM "${name}"`)
          .all()
          .filter((row) => !(name === 'tokens' && isRecord(row) && row['id'] === callerID)),
      }));

  // the removal starts on the access check's first read of the grants
  const refused: Record<string, string> = {};
  const changed: string[] = [];

  for (const [index, procedure] of aboveRead.filter((each) => each in inputs).entries()) {
    const node = procedure
      .split('.')
      .reduce<unknown>(
        (parent, segment) => (isRecord(parent) ? parent[segment] : undefined),
        ctx.impd.api.router,
      );

    invariant(node instanceof Procedure, `${procedure} is no procedure`);

    const callerName = `caller-${String(index)}`;

    await ctx.client.tokens.create({ name: callerName, scope: 'manage' });

    const callerRow = await ctx.db
      .selectFrom('tokens')
      .select('id')
      .where('name', '=', callerName)
      .executeTakeFirstOrThrow();

    const before = snapshot(callerRow.id);

    const [settled] = await Promise.allSettled([
      (async () => {
        const result = await callProcedure(node, inputs[procedure], {
          context: {
            principal: buildRemovedAfterAccessPrincipal(
              buildMockPrincipal({ credentialId: callerRow.id, revokedBy: [callerRow.id] }),
              () => removeTokenRecord(ctx.db, callerRow.id),
            ),
            ends: null,
          },
          path: procedure.split('.'),
        });

        // a stream reports its failure when it is read
        if (procedure.endsWith('Stream')) {
          const stream = z
            .custom<AsyncIterable<unknown>>(
              (value) =>
                typeof value === 'object' && value !== null && Symbol.asyncIterator in value,
            )
            .parse(result);

          await Array.fromAsync(stream);
        }
      })(),
    ]);

    refused[procedure] =
      settled.status === 'rejected' && isRecord(settled.reason)
        ? String(settled.reason['code'])
        : 'ran';

    if (JSON.stringify(snapshot(callerRow.id)) !== JSON.stringify(before)) {
      changed.push(procedure);
    }
  }

  expect(
    Object.fromEntries(Object.entries(refused).filter(([, code]) => code !== 'UNAUTHORIZED')),
  ).toStrictEqual({});

  expect(changed).toStrictEqual([]);
});

test('it puts the access check on every procedure of the router', async () => {
  const ctx = await setupTest();

  const procedures: { path: string; checks: number; expected: number }[] = [];

  const open = new Set(
    collectProcedureAccess(callerContract)
      .filter((entry) => entry.access?.on === 'none')
      .map((item) => item.path),
  );

  walkProcedureContractsSync(callerContract, (_contract, path) => {
    const isOpen = open.has(path.join('.'));
    const router = isOpen ? ctx.impd.api.openRouter : ctx.impd.api.router;

    const node = path.reduce<unknown>(
      (parent, segment) => (isRecord(parent) ? parent[segment] : undefined),
      router,
    );

    procedures.push({
      path: path.join('.'),
      checks: node instanceof Procedure ? node['~orpc'].orderedMiddlewares.length : -1,
      expected: isOpen ? 0 : 1,
    });
  });

  expect(procedures).not.toBeEmpty();

  expect(procedures.filter((procedure) => procedure.checks !== procedure.expected)).toStrictEqual(
    [],
  );
});

test("#auth.passkey.remove refuses a passkey that impd doesn't hold", async () => {
  const ctx = await setupTest();

  await expect(ctx.client.auth.passkey.remove({ id: 'passkey-1' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'oauth-passkey passkey-1 not found',
    data: { kind: 'oauth-passkey', name: 'passkey-1' },
  });
});
