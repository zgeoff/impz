import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROCEDURE_LIMITS, partFlagGaps } from '@impz/api';
import type { ImpContract } from '@impz/api';
import { runCommand } from '@impz/process-bun';
import { network } from '@impz/shared/test-utils/network';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import packageJson from '../../package.json' with { type: 'json' };
import { MOVE_TICKET_PREFIX, buildTicketHeader } from '../imp-ops/moves/build-ticket-header';
import { readPeerResponse } from '../imp-ops/moves/read-peer-response';
import { signPeerRequest } from '../imp-ops/moves/sign-peer-request';
import type { ImpService } from '../imps/imps/imp-service';
import { ROOT_TOKEN_ID } from '../platform/caller/constants';
import { createImage } from '../platform/db/create-image';
import { readImpByName } from '../platform/db/list-imps';
import { listMoveTickets } from '../platform/db/read-move-ticket';
import { ImpdError } from '../platform/errors/impd-error';
import { buildSessionValue } from '../platform/http/session-cookie';
import { mintOpaqueToken } from '../platform/secrets/mint-opaque-token';
import { listApiCalls } from '../services/access/storage/list-api-calls';
import { buildMockTrustedIssuerRecord } from '../test-utils/identity/build-mock-trusted-issuer-record';
import { createStubPeerHost } from '../test-utils/imp-ops/create-stub-peer-host';
import type { StubPeerHost } from '../test-utils/imp-ops/create-stub-peer-host';
import { buildMockNewImage } from '../test-utils/imps/build-mock-new-image';
import { createBuilderImage } from '../test-utils/imps/create-builder-image';
import { createFilesTar } from '../test-utils/imps/create-files-tar';
import { createStubCloudflareApi } from '../test-utils/network/create-stub-cloudflare-api';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { claimPeerListener } from '../test-utils/surface/claim-peer-listener';
import type { PeerListener } from '../test-utils/surface/claim-peer-listener';
import { tryExecSocket, tryTunnelSocket } from '../test-utils/surface/try-exec-socket';
import { buildStubCpuCgroups } from '../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubZfsStorage } from '../test-utils/vm/build-stub-zfs-storage';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { readSleepMeta } from '../test-utils/vm/read-sleep-meta';
import { seedSleepMeta } from '../test-utils/vm/seed-sleep-meta';
import { startStubInnerAgent } from '../test-utils/vm/start-stub-inner-agent';
import type { CpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import type { HostResources } from '../vm/host/host-resources';
import { buildImagePaths } from '../vm/storage/build-imp-paths';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../vm/storage/storage-backend';

interface SetupOptions {
  readonly cgroups: CpuCgroups;
  readonly host?: Partial<HostResources>;
  readonly beforeVmState?: () => Promise<void>;
  readonly createStorage?: (dataDir: string) => StorageBackend;
  readonly openBuilderExec?: ImpService['openBuilderExec'];

  // a listener for peer calls, on an address that impd takes them from
  readonly listener?: PeerListener;
  readonly env?: Readonly<Record<string, string>>;
}

interface SignedCall {
  readonly request: Request;
  readonly response: Response;
}

async function setupTest(options: SetupOptions) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // a domain makes impd look up its zone and its ACME directory in the background, and neither
  // answers in a test
  network.use(
    http.get('https://acme-v02.api.letsencrypt.org/directory', () => HttpResponse.error()),
    http.get('https://api.cloudflare.com/client/v4/zones', () => HttpResponse.error()),
  );

  const taintDir = await mkdtemp(join(tmpdir(), 'build-app-taint-'));

  stack.defer(() => rm(taintDir, { recursive: true, force: true }));

  const taintPath = join(taintDir, 'tainted');

  const createStorage = (dataDir: string): StorageBackend => {
    const storage = createXfsBackend({
      run: runCommand,
      now: Date.now,
      dataDir,
      cloneFile: copyFile,
    });

    return {
      ...storage,
      openPart: async (key, part) => {
        if (part === 'vmstate') {
          await options.beforeVmState?.();
        }

        return storage.openPart(key, part);
      },
    };
  };

  const harness = await startTestImpd(stack, {
    env: { ...readImpEnv(), ...options.listener?.env, ...options.env },
    rootToken: options.listener?.rootToken ?? 'root-token',
    frozenClockMs: Date.UTC(2026, 0, 1),
    cgroups: options.cgroups,
    ...(options.createStorage !== undefined && { createStorage: options.createStorage }),
    ...(options.beforeVmState !== undefined && { createStorage }),
    boundaries: {
      ...(options.openBuilderExec !== undefined && {
        agent: { openBuilderExec: options.openBuilderExec },
      }),
      ...(options.host !== undefined && { host: options.host }),
      ...(options.listener !== undefined && { apiHostname: options.listener.address }),
    },
    kernelFiles: {
      taintPath,
      bootIdPath: join(taintDir, 'boot_id'),
      kmsgPath: join(taintDir, 'kmsg'),
      pidNamespacePath: join(taintDir, 'pid'),
    },
  });

  const own = await harness.client.hosts.readKey();

  // a call that a peer signs for a path of this host's peer URL, sent to that URL
  const sendSigned = async (
    listener: Readonly<PeerListener>,
    by: Readonly<StubPeerHost>,
    path: string,
    call: Readonly<{ headers?: Record<string, string>; body?: unknown }> = {},
  ): Promise<SignedCall> => {
    const url = `${listener.url}${path}`;

    const bytes =
      call.body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(call.body));

    const headers = signPeerRequest(
      { issuer: by.issuer, sign: by.signer.sign, now: harness.now },
      {
        url,
        headers: {
          ...(bytes !== undefined && { 'content-type': 'application/json' }),
          ...call.headers,
        },
        bytes,
      },
    );

    const init = { method: 'POST', headers, body: bytes ?? null };

    const response = await listener.send(new Request(url, init));

    return { request: new Request(url, init), response };
  };

  const ownRecord = buildMockTrustedIssuerRecord({ issuer: own.issuer, keys: [own.key] });

  // the answer, with its body read, once this host's signature on it checks for the request
  const readSignedAnswer = (call: Readonly<SignedCall>): Promise<Response> =>
    readPeerResponse(
      {
        readIssuer: (issuer) => {
          const found = issuer === own.issuer ? ownRecord : null;

          return Promise.resolve(found);
        },
      },
      {
        path: new URL(call.request.url).pathname,
        issuer: own.issuer,
        request: { method: 'POST', targetUri: call.request.url, headers: call.request.headers },
        response: call.response,
      },
    );

  return Object.assign(harness, {
    taintPath,
    port: new URL(harness.url).port,
    sendSigned,
    readSignedAnswer,
  });
}

test('it serves system.info from config and the database', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const { storage, ...info } = await ctx.client.system.info();

  expect(storage.backend).toBe('xfs');
  expect(storage.availableBytes).toBeGreaterThan(0);

  expect(info).toStrictEqual({
    version: packageJson.version,
    ramBudgetMib: 16_384,
    ramUsedMib: 0,
    ramReservedMib: 0,
    ramCommittedMib: 0,
    ramPriorityKeptMib: 0,
    ramSleepingMib: 0,
    ramPrioritySleepingMib: 0,
    awakeCount: 0,
    impCount: 0,
    sessionCount: 0,
    bootStatus: { coldBoots: 0, outdated: { firecracker: 0, kernel: 0, agent: 0 } },
    firecrackerVersion: 'v1.17.0',
    guestArch: expect.toBeOneOf(['x86_64', 'arm64']),
    guestKernel: { version: '6.1.188', sha256: 'a'.repeat(64) },
    systemDrive: { sha256: 'b'.repeat(64) },
    guest: { scratchDir: '/tmp', isClearedOnBoot: false },
    tailscale: { enabled: false, state: null, hostname: null, ip: null, names: null },
    cpu: { hostCpus: 8, limitsEnforced: true },
    rebootReason: null,
    host: {
      kernel: expect.any(String),
      cpuModel: expect.toBeOneOf([expect.any(String), null]),
      isNested: expect.any(Boolean),
      hugePages: 'off',
      hugePool: null,
      bootTemplates: null,
    },
    artifacts: { bad: [], badCount: 0 },
    defaults: { memoryMib: 2048, image: null },
    egress: { isEnforced: true },
    public: null,
    https: null,
    features: {
      signedMoves: true,
      sessionOffsets: true,
      ...Object.fromEntries(Object.keys(partFlagGaps).map((name) => [name, true])),
      grantableTokens: true,
      tokenUpdate: true,
      tokenImageAdd: true,
      secretRebind: true,
      databaseCopy: true,
      imageOpStream: true,
      imageBuilds: true,
      execRequire: true,
      oauthGrants: true,
      secretFilesGc: true,
      sessionLog: true,
      publicEgress: true,
      oauthSecrets: true,
      secretUpstream: true,
      secretPresets: true,
      backupOptOut: true,
      brokerRefusals: true,
      grantFilters: true,
      readOnlyFiles: true,
      execDropSysAdmin: true,
      guestScratch: true,
      imagePins: true,
      imageAliases: true,
      buildContextUpload: true,
      destroyIdCheck: true,
      eventCursor: true,
      secretGenerations: true,
      githubAppSecrets: true,
      grantScopes: true,
      trustGrants: true,
      memoryForks: true,
      projects: true,
      secretIdentity: false,
      tokenGrants: true,
      hostTrust: true,
      moveSets: true,
    },
    ksm: null,
  });
});

test('it hands the open call to the move handler', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const response = await fetch(`${ctx.url}/move/open`, { method: 'POST' });

  expect({ status: response.status, body: await response.json() }).toStrictEqual({
    status: 403,
    body: expect.objectContaining({ error: 'moves come only over the tailnet' }),
  });
});

test.each(['accept', 'abort', 'ask', 'done'])(
  'it hands the send call %s to the move handler',
  async (call) => {
    const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
    const response = await fetch(`${ctx.url}/move/send/${call}`, { method: 'POST' });

    expect({ status: response.status, body: await response.json() }).toStrictEqual({
      status: 403,
      body: expect.objectContaining({ error: 'moves come only over the tailnet' }),
    });
  },
);

test('it mints a set ticket for an open call that a trusted host signs from an allowed address, and signs the answer', async () => {
  const listener = claimPeerListener();

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    listener,
    env: { IMP_MOVE_SETS: 'true' },
  });

  const sender = await createStubPeerHost();

  await ctx.client.hosts.trust({ name: 'sender', key: sender.key });

  const sent = await ctx.sendSigned(listener, sender, '/move/open', {
    body: { name: 'web', project: null, bytes: 4096, diskBytes: 8192, formats: ['disk'] },
  });

  const answer = await ctx.readSignedAnswer(sent);

  expect({ status: answer.status, body: await answer.json() }).toStrictEqual({
    status: 200,
    body: {
      ticket: expect.any(String),
      firstReadByMs: ctx.now() + 30 * 60 * 1000,
      needsSystemDrive: false,
      format: 'disk',
    },
  });
});

test('it refuses with a signed answer an open call that a trusted host signs while the setting is off', async () => {
  const listener = claimPeerListener();

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    listener,
    env: { IMP_MOVE_SETS: 'false' },
  });

  const sender = await createStubPeerHost();

  await ctx.client.hosts.trust({ name: 'sender', key: sender.key });

  const sent = await ctx.sendSigned(listener, sender, '/move/open', {
    body: { name: 'web', project: null, bytes: 4096, diskBytes: 8192, formats: ['disk'] },
  });

  const answer = await ctx.readSignedAnswer(sent);
  const tickets = await listMoveTickets(ctx.db);

  expect({ status: answer.status, body: await answer.json(), tickets }).toStrictEqual({
    status: 412,
    body: {
      defined: false,
      code: 'PRECONDITION_FAILED',
      message: 'this host does not take moves over sets',
      error: 'this host does not take moves over sets',
    },
    tickets: [],
  });
});

test('it refuses an open call that a host it does not trust signs from an allowed address', async () => {
  const listener = claimPeerListener();

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    listener,
    env: { IMP_MOVE_SETS: 'true' },
  });

  const stranger = await createStubPeerHost();

  const sent = await ctx.sendSigned(listener, stranger, '/move/open', {
    body: { name: 'web', project: null, bytes: 4096, diskBytes: 8192, formats: ['disk'] },
  });

  const tickets = await listMoveTickets(ctx.db);

  expect({
    status: sent.response.status,
    body: await sent.response.json(),
    tickets,
  }).toStrictEqual({
    status: 401,
    body: {
      defined: false,
      code: 'UNAUTHORIZED',
      message: 'no trusted key signed this request',
      error: 'no trusted key signed this request',
    },
    tickets: [],
  });
});

test('it refuses with a signed answer a second copy of an open call it answered', async () => {
  const listener = claimPeerListener();

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    listener,
    env: { IMP_MOVE_SETS: 'true' },
  });

  const sender = await createStubPeerHost();

  await ctx.client.hosts.trust({ name: 'sender', key: sender.key });

  const sent = await ctx.sendSigned(listener, sender, '/move/open', {
    body: { name: 'web', project: null, bytes: 4096, diskBytes: 8192, formats: ['disk'] },
  });

  const replayed = await listener.send(sent.request);
  const answer = await ctx.readSignedAnswer({ request: sent.request, response: replayed });
  const tickets = await listMoveTickets(ctx.db);

  expect({
    first: sent.response.status,
    status: answer.status,
    body: await answer.json(),
    tickets: tickets.length,
  }).toStrictEqual({
    first: 200,
    status: 401,
    body: {
      defined: false,
      code: 'UNAUTHORIZED',
      message: 'this request cannot be used',
      error: 'this request cannot be used',
    },
    tickets: 1,
  });
});

test('it refuses an open call for a name in use with a signed answer that names no imp', async () => {
  const listener = claimPeerListener();

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    listener,
    env: { IMP_MOVE_SETS: 'true' },
  });

  const sender = await createStubPeerHost();

  await ctx.client.hosts.trust({ name: 'sender', key: sender.key });
  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web', image: 'ubuntu' });

  const sent = await ctx.sendSigned(listener, sender, '/move/open', {
    body: { name: 'web', project: null, bytes: 4096, diskBytes: 8192, formats: ['disk'] },
  });

  const answer = await ctx.readSignedAnswer(sent);

  expect({ status: answer.status, body: await answer.json() }).toStrictEqual({
    status: 409,
    body: {
      defined: false,
      code: 'CONFLICT',
      message: 'the name of this move is in use on this host',
      error: 'the name of this move is in use on this host',
    },
  });
});

test('it refuses an open call this host has no room for with a signed answer that gives no byte count', async () => {
  const listener = claimPeerListener();

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    listener,
    env: { IMP_MOVE_SETS: 'true' },
  });

  const sender = await createStubPeerHost();

  await ctx.client.hosts.trust({ name: 'sender', key: sender.key });

  const sent = await ctx.sendSigned(listener, sender, '/move/open', {
    body: {
      name: 'web',
      project: null,
      bytes: 1_000_000_000_000_000,
      diskBytes: 1_000_000_000_000_000,
      formats: ['disk'],
    },
  });

  const answer = await ctx.readSignedAnswer(sent);

  expect({ status: answer.status, body: await answer.json() }).toStrictEqual({
    status: 507,
    body: {
      defined: false,
      code: 'DISK_FULL',
      message: 'this host has no room for this move',
      error: 'this host has no room for this move',
    },
  });
});

test.each(['accept', 'abort', 'ask', 'done'])(
  'it answers the send call %s that a trusted host signs from an allowed address with its handler’s signed answer',
  async (call) => {
    const listener = claimPeerListener();

    const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups, listener });
    const receiver = await createStubPeerHost();

    await ctx.client.hosts.trust({ name: 'receiver', key: receiver.key });

    const sent = await ctx.sendSigned(listener, receiver, `/move/send/${call}`, {
      headers: buildTicketHeader(mintOpaqueToken(MOVE_TICKET_PREFIX).text),
    });

    const answer = await ctx.readSignedAnswer(sent);

    expect({ status: answer.status, body: await answer.json() }).toStrictEqual({
      status: 401,
      body: {
        defined: false,
        code: 'UNAUTHORIZED',
        message: 'no such move ticket',
        error: 'no such move ticket',
        data: { reason: 'no-such-ticket' },
      },
    });
  },
);

test('it reports the RAM kept for priority imps less what an awake priority imp uses', async () => {
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_PRIORITY_RAM_MIB', '500');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'chat-a' });
  await createReadyImp(ctx.client, { name: 'agent-a' });

  const info = await ctx.client.system.info();

  expect(info.ramPriorityKeptMib).toBe(200);
});

test('it reports no RAM kept for priority imps once awake priority imps use all of it', async () => {
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_PRIORITY_RAM_MIB', '500');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'chat-a' });
  await createReadyImp(ctx.client, { name: 'chat-b' });

  const info = await ctx.client.system.info();

  expect(info.ramPriorityKeptMib).toBe(0);
});

test('it reports the memory of sleeping priority imps apart from every sleeper', async () => {
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_PRIORITY_RAM_MIB', '500');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'chat-a' });
  await createReadyImp(ctx.client, { name: 'agent-a' });

  await ctx.client.imps.sleep({ name: 'chat-a' });
  await ctx.client.imps.sleep({ name: 'agent-a' });

  const info = await ctx.client.system.info();

  expect([info.ramSleepingMib, info.ramPrioritySleepingMib, info.ramPriorityKeptMib]).toStrictEqual(
    [1024, 512, 500],
  );
});

test('it counts a waking imp in its reservation and not among the sleepers', async () => {
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_WAKE_RESERVE_MIB', '700');

  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'idle' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'idle' });

  const gate = ctx.fake.hold('wake');
  const waking = ctx.client.imps.wake({ name: 'dev' });

  await gate.reached;

  const info = await ctx.client.system.info();

  gate.release();

  await waking;

  expect([info.ramSleepingMib, info.ramReservedMib]).toStrictEqual([512, 700]);
});

test('it reports cpu limits as not enforced on a host without a cpu controller', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups({ isEnforced: false }).cgroups });
  const info = await ctx.client.system.info();

  expect(info.cpu).toStrictEqual({ hostCpus: 8, limitsEnforced: false });
});

test('it reports cpu limits as not enforced on a host that reads no cgroups', async () => {
  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    host: { cgroups: null },
  });

  const info = await ctx.client.system.info();

  expect(info.cpu).toStrictEqual({ hostCpus: 8, limitsEnforced: false });
});

test('it rejects a request with the wrong token', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  const sendClientRequest = (request: Request) => ctx.impd.api.app.handle(request);

  const client: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: 'Bearer wrong' },
      fetch: (url, init) => sendClientRequest(new Request(url, init)),
    }),
  );

  await expect(client.system.info()).rejects.toMatchObject({ response: { status: 401 } });
});

test('it answers 404 for a procedure the API does not have', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  const response = await ctx.impd.api.app.handle(
    new Request('http://impd.test/rpc/nope/missing', {
      method: 'POST',
      headers: { authorization: 'Bearer root-token', 'content-type': 'application/json' },
      body: '{}',
    }),
  );

  const body = await response.text();

  expect(response.status).toBe(404);
  expect(body).toBe('not found');
});

test('it refuses a build context upload without a token', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  const response = await ctx.impd.api.app.handle(
    new Request('http://impd.test/images/build-context?name=web', {
      method: 'POST',
      body: 'context',
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(401);
  expect(body).toStrictEqual({ error: 'unauthorized' });
});

test('it answers a conflict that is not a move without Retry-After', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const response = await ctx.impd.api.app.handle(
    new Request('http://impd.test/rpc/imps/create', {
      method: 'POST',
      headers: { authorization: 'Bearer root-token', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { name: 'dev' } }),
    }),
  );

  expect(response.status).toBe(409);
  expect(response.headers.get('retry-after')).toBeNull();
});

test('it answers /health with the reboot a kernel oops needs', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await writeFile(ctx.taintPath, '128\n');

  const response = await ctx.impd.api.app.handle(new Request('http://impd.test/health'));
  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: ['host needs a reboot: a kernel oops'],
  });
});

test("it answers /health with the zfs_uiomove bug of the host's kernel module", async () => {
  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    createStorage: buildStubZfsStorage('tank/imp', {
      moduleVersion: '2.3.4-1ubuntu2',
      isUiomoveBugAllowed: true,
    }).createStorage,
  });

  const response = await ctx.impd.api.app.handle(new Request('http://impd.test/health'));
  const body: unknown = await response.json();

  expect(body).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: [
      'the zfs kernel module 2.3.4-1ubuntu2 has the zfs_uiomove short-copy bug (openzfs/zfs#15918): a VM killed during a disk read can oops the kernel and hold its disk until a reboot; modules 2.3.7, 2.4.2 and later fix it',
    ],
  });
});

test('it serves the reboot a kernel oops needs in system.info', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await writeFile(ctx.taintPath, '128\n');

  const info = await ctx.client.system.info();

  expect(info.rebootReason).toBe('a kernel oops');
});

test('it answers /health as ready once impd marks itself ready', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const response = await ctx.impd.api.app.handle(new Request('http://impd.test/health'));
  const body: unknown = await response.json();

  expect(body).toStrictEqual({ status: 'ok', ready: true, warnings: [] });
});

test('it answers a HEAD on /health with an empty body', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const response = await fetch(`http://127.0.0.1:${ctx.port}/health`, { method: 'HEAD' });
  const body = await response.text();

  expect(response.status).toBe(200);
  expect(body).toBe('');
});

test('it creates a running imp on the first slot with its own tap', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  expect(created).toMatchObject({
    name: 'dev',
    image: 'ubuntu',
    state: 'running',
    slot: 0,
    ip: '10.66.0.2',
    port: 40_000,
    url: 'http://dev.imp.localhost:7080',
    ramMib: 300,
    rssMib: 340,
  });

  expect(ctx.taps).toStrictEqual(['imp0']);
});

test('it stops an imp gracefully', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const stopped = await ctx.client.imps.stop({ name: 'dev' });

  expect(stopped.state).toBe('stopped');
  expect(ctx.fake.stops).toStrictEqual([{ pid: 1001, graceful: true }]);
});

test('it starts a stopped imp and counts it as awake', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const started = await ctx.client.imps.start({ name: 'dev' });
  const info = await ctx.client.system.info();

  expect(started.state).toBe('running');

  expect(info).toMatchObject({
    impCount: 1,
    awakeCount: 1,
    ramUsedMib: 300,
    ramCommittedMib: 2048,
  });
});

test('it destroys an imp and its VM', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.remove({ name: 'dev' });

  const imps = await ctx.client.imps.list();

  expect(imps).toStrictEqual([]);
  expect(ctx.fake.alive.size).toBe(0);
});

test('it reports only the local URL when impd has no domain', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'box' });

  const urls = await ctx.client.imps.url({ name: 'box' });

  expect(urls).toStrictEqual({
    local: 'http://box.imp.localhost:7080',
    https: null,
    public: null,
    service: null,
    tailnet: null,
    services: [],
  });
});

test('it reports the https URL when impd has a domain', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'box' });

  const urls = await ctx.client.imps.url({ name: 'box' });

  expect(urls.https).toBe('https://box.imp.example.com');
});

test('it reports the URLs of an imp in a project on its host label', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });
  const urls = await ctx.client.imps.url({ name: seeded.id });
  const shown = await ctx.client.imps.get({ name: seeded.id });

  expect([urls, shown.url]).toStrictEqual([
    {
      local: 'http://pr-142--shop.imp.localhost:7080',
      https: 'https://pr-142--shop.imp.example.com',
      public: null,
      service: null,
      tailnet: null,
      services: [],
    },
    'http://pr-142--shop.imp.localhost:7080',
  ]);
});

test('it refuses an imp named like the API host’s first label', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_API_HOST', 'dash.imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await expect(createReadyImp(ctx.client, { name: 'dash' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.toInclude("dash.imp.example.com serves impd's API and dashboard"),
  });
});

test('it reports the API host in system.info and keeps imp URLs on the domain', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_API_HOST', 'dash.imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'box' });

  const urls = await ctx.client.imps.url({ name: 'box' });
  const info = await ctx.client.system.info();

  expect(urls.https).toBe('https://box.imp.example.com');

  expect(info.https).toStrictEqual({
    domain: 'imp.example.com',
    apiHost: 'dash.imp.example.com',
    dnsToken: null,
  });
});

test('it names a missing DNS token file as an error in system.info, and still answers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'imp-dns-token-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN_FILE', join(directory, 'dns-api-token'));

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  const info = await ctx.client.system.info();

  expect(info.https).toStrictEqual({
    domain: 'imp.example.com',
    apiHost: 'imp.example.com',
    dnsToken: {
      isOk: false,
      error: `cannot read the DNS API token from ${join(directory, 'dns-api-token')}: ENOENT`,
      at: new Date(ctx.now()),
    },
  });
});

test('it reads a DNS token file put in place after start, and never shows the token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'imp-dns-token-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN_FILE', join(directory, 'dns-api-token'));

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await writeFile(join(directory, 'dns-api-token'), 'cf-secret-token\n');

  const info = await ctx.client.system.info();

  expect(info.https?.dnsToken?.isOk).toBe(true);
  expect(JSON.stringify(info)).not.toContain('cf-secret-token');
});

test('it exposes an imp with a basic credential shown once', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const cloudflare = createStubCloudflareApi({ tokens: ['unused'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  await createReadyImp(ctx.client, { name: 'web' });

  const exposed = await ctx.client.imps.expose({ name: 'web', auth: 'basic' });

  expect(exposed).toStrictEqual({
    url: 'https://web.imp.example.com',
    auth: 'basic',
    user: 'imp',
    credential: exposed.credential,
  });

  expect(exposed.credential).toMatch(/^[\w-]{43}$/u);
});

test('it shows an exposed imp as public', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'basic' });

  const imp = await ctx.client.imps.get({ name: 'web' });

  expect(imp.public).toStrictEqual({ auth: 'basic' });
});

test('it gives an exposed imp its public URL', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'basic' });

  const urls = await ctx.client.imps.url({ name: 'web' });

  expect(urls.public).toBe('https://web.imp.example.com');
});

test('it counts exposed imps in system.info, with no token check for a token from the env', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const cloudflare = createStubCloudflareApi({ tokens: ['unused'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'basic' });

  const info = await ctx.client.system.info();

  expect(info.public).toStrictEqual({
    ip: '203.0.113.7',
    imps: 1,
    records: { at: expect.toBeValidDate(), isOk: true, error: null },
  });

  expect(info.https).toStrictEqual({
    domain: 'imp.example.com',
    apiHost: 'imp.example.com',
    dnsToken: null,
  });
});

test('it keeps only a hash of an exposed imp’s credential', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'web' });

  const exposed = await ctx.client.imps.expose({ name: 'web', auth: 'basic' });

  const row = await ctx.db
    .selectFrom('imps')
    .select(['public_hash', 'public_user'])
    .executeTakeFirstOrThrow();

  invariant(exposed.credential !== null);

  expect(row.public_user).toBe('imp');
  expect(row.public_hash).toBeString();
  expect(row.public_hash).not.toContain(exposed.credential);
});

test('it gives a new credential to a second expose', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const cloudflare = createStubCloudflareApi({ tokens: ['unused'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  await createReadyImp(ctx.client, { name: 'web' });

  const first = await ctx.client.imps.expose({ name: 'web', auth: 'basic' });
  const again = await ctx.client.imps.expose({ name: 'web', auth: 'token' });

  expect(again).toStrictEqual({
    url: 'https://web.imp.example.com',
    auth: 'token',
    user: null,
    credential: again.credential,
  });

  expect(again.credential).toMatch(/^[\w-]{43}$/u);
  expect(again.credential).not.toBe(first.credential);
});

test('it ends an exposure on unexpose', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'web' });

  await ctx.client.imps.expose({ name: 'web', auth: 'basic' });

  const unexposed = await ctx.client.imps.unexpose({ name: 'web' });
  const urls = await ctx.client.imps.url({ name: 'web' });

  expect(unexposed.public).toBeUndefined();
  expect(urls.public).toBeNull();
});

test('it refuses an expose when impd has no public mode', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'web' });

  await expect(ctx.client.imps.expose({ name: 'web', auth: 'none' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('it reports neither public mode nor HTTPS in system.info without a domain', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const info = await ctx.client.system.info();

  expect(info.public).toBeNull();
  expect(info.https).toBeNull();
});

test('it refuses to expose an imp that does not exist', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await expect(ctx.client.imps.expose({ name: 'nope', auth: 'none' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'nope' },
  });
});

test('it refuses a user name on an expose without basic auth', async () => {
  updateEnv('IMP_DOMAIN', 'imp.example.com');
  updateEnv('IMP_DNS_PROVIDER', 'cloudflare');
  updateEnv('IMP_DNS_API_TOKEN', 'unused');
  updateEnv('IMP_PUBLIC_IP', '203.0.113.7');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await expect(
    ctx.client.imps.expose({ name: 'nope', auth: 'token', user: 'ann' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it boots ubuntu when the configured default image is missing', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const created = await createReadyImp(ctx.client, { name: 'a' });

  expect(created.image).toBe('ubuntu');
});

test('it boots the configured default image, and names an imp made without a name', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const baseImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, baseImage.digest).rootfs, 'rootfs');

  await createImage(ctx.db, baseImage);

  const created = await createReadyImp(ctx.client, {});

  expect(created.image).toBe('base');
  expect(created.name).toMatch(/^imp-[a-z0-9]{4}$/u);
});

test('it rejects a duplicate name', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(createReadyImp(ctx.client, { name: 'dev' })).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'imp', name: 'dev' },
  });
});

test('it rejects an unknown image', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await expect(createReadyImp(ctx.client, { name: 'other', image: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'image', name: 'nope' },
  });
});

test('it marks a running imp stopped when its VM died', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.alive.clear();

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.state).toBe('stopped');
});

test('it refuses to remove an image an imp uses', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.images.remove({ name: 'ubuntu' })).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('it pins an image and lists it as pinned', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu' }));

  const pinned = await ctx.client.images.pin({ name: 'ubuntu' });
  const images = await ctx.client.images.list();

  expect(pinned).toMatchObject({ name: 'ubuntu', pinned: true });
  expect(images).toPartiallyContain({ name: 'ubuntu', pinned: true });
});

test('it unpins a pinned image', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu' }));

  await ctx.client.images.pin({ name: 'ubuntu' });

  const unpinned = await ctx.client.images.unpin({ name: 'ubuntu' });

  expect(unpinned).toMatchObject({ name: 'ubuntu', pinned: false });
});

test('it refuses to pin an image this impd does not have', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await expect(ctx.client.images.pin({ name: 'missing' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it makes a template image from an imp', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const template = await ctx.client.images.add({ imp: 'dev', name: 'tools' });

  expect(template).toMatchObject({ name: 'tools', ref: 'imp:dev', source: 'imp' });
});

test('it creates an imp from a template image', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.images.add({ imp: 'dev', name: 'tools' });

  const copy = await createReadyImp(ctx.client, { name: 'copy', image: 'tools' });

  expect(copy.image).toBe('tools');
});

test('it lists a template image beside the image it came from', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.images.add({ imp: 'dev', name: 'tools' });

  const images = await ctx.client.images.list();

  expect(images.map((image) => [image.name, image.source])).toStrictEqual([
    ['tools', 'imp'],
    ['ubuntu', 'oci'],
  ]);
});

test('it sleeps an imp and ends its VM', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const asleep = await ctx.client.imps.sleep({ name: 'dev' });

  expect(asleep.state).toBe('sleeping');
  expect(asleep.sleptAt).toBeValidDate();
  expect(ctx.fake.alive.size).toBe(0);
});

test('it reports what the sleepers take back on a wake, and the default image, in system.info', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const info = await ctx.client.system.info();

  expect(info).toMatchObject({
    ramSleepingMib: 2048,
    ramCommittedMib: 0,
    defaults: { memoryMib: 2048, image: 'ubuntu' },
  });
});

test('it wakes a sleeping imp from its snapshot', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const awake = await ctx.client.imps.wake({ name: 'dev' });

  expect(awake).toMatchObject({ state: 'running', ramMib: 300 });
  expect(ctx.fake.wakes).toStrictEqual([1002]);
});

test('it wakes a sleeping imp it holds, until the hold ends', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const held = await ctx.client.imps.hold({ name: 'dev', seconds: 60 });

  expect(held.state).toBe('running');
  expect(held.holdUntil?.getTime()).toBe(ctx.now() + 60_000);
});

test('it releases a hold with seconds 0', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 60 });

  const released = await ctx.client.imps.hold({ name: 'dev', seconds: 0 });

  expect(released.holdUntil).toBeUndefined();
});

test('it boots cold when the snapshot belongs to another firecracker', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const meta = await readSleepMeta(ctx.db, created.id);

  invariant(meta);

  await seedSleepMeta(ctx.db, created.id, { ...meta, firecrackerVersion: 'v0.1.0' });

  const awake = await ctx.client.imps.wake({ name: 'dev' });

  expect(awake.state).toBe('running');
  expect(ctx.fake.wakes).toStrictEqual([]);
});

test('it sleeps the least recently active imp to fit a new one in the budget', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'a' });

  ctx.advance(1000);

  await createReadyImp(ctx.client, { name: 'b' });

  ctx.advance(1000);

  await createReadyImp(ctx.client, { name: 'c' });

  const imps = await ctx.client.imps.list();

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'running'],
    ['c', 'running'],
  ]);
});

test('it refuses a wake that needs more RAM than the held imps leave', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'a' });

  await ctx.client.imps.sleep({ name: 'a' });

  await createReadyImp(ctx.client, { name: 'b' });
  await createReadyImp(ctx.client, { name: 'c' });

  await ctx.client.imps.hold({ name: 'b', seconds: 600 });
  await ctx.client.imps.hold({ name: 'c', seconds: 600 });

  await expect(ctx.client.imps.wake({ name: 'a' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: { budgetMib: 800, requestedMib: 300 },
  });
});

test('it keeps the sleeping imp and its snapshot when the budget turns away a cold boot', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const asleep = await createReadyImp(ctx.client, { name: 'a' });

  await ctx.client.imps.sleep({ name: 'a' });

  await createReadyImp(ctx.client, { name: 'b' });
  await createReadyImp(ctx.client, { name: 'c' });

  await ctx.client.imps.hold({ name: 'b', seconds: 600 });
  await ctx.client.imps.hold({ name: 'c', seconds: 600 });

  const meta = await readSleepMeta(ctx.db, asleep.id);

  invariant(meta);

  await seedSleepMeta(ctx.db, asleep.id, { ...meta, firecrackerVersion: 'v0.1.0' });

  await expect(ctx.client.imps.wake({ name: 'a' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  const row = await readImpByName(ctx.db, 'a');

  expect(row?.state).toBe('sleeping');

  const sleptMeta = await readSleepMeta(ctx.db, asleep.id);

  expect(sleptMeta).not.toBeNull();
});

test('it leaves nothing behind when an imp is larger than the RAM budget', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await expect(createReadyImp(ctx.client, { name: 'huge', memoryMib: 900 })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  const imps = await ctx.client.imps.list();
  const dirs = await readdir(join(ctx.dataDir, 'imps'));

  expect(imps).toStrictEqual([]);
  expect(dirs).toStrictEqual([]);
});

test('it frees the name and the slot of a create the RAM budget refused', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await Promise.allSettled([createReadyImp(ctx.client, { name: 'huge', memoryMib: 900 })]);

  const created = await createReadyImp(ctx.client, { name: 'huge', memoryMib: 512 });

  expect(created).toMatchObject({ state: 'running', slot: 0 });
});

test('it records a boot failure as the error state with its first line', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  ctx.fake.queue('boot', 'fail');

  await expect(createReadyImp(ctx.client, { name: 'dev' })).rejects.toThrow();

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp).toMatchObject({
    state: 'error',
    error: 'boot failed: no agent',
  });
});

test('it starts an imp in error', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  ctx.fake.queue('boot', 'fail');

  await Promise.allSettled([createReadyImp(ctx.client, { name: 'dev' })]);

  const started = await ctx.client.imps.start({ name: 'dev' });

  expect(started.state).toBe('running');
});

test('it re-adopts live VMs on reconcile, even with a silent agent', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'alive' });
  await createReadyImp(ctx.client, { name: 'dead' });
  await createReadyImp(ctx.client, { name: 'asleep' });

  await ctx.client.imps.sleep({ name: 'asleep' });

  const dead = await ctx.client.imps.get({ name: 'dead' });

  ctx.fake.alive.delete(1002);
  ctx.fake.queue('agentReady', 'fail');

  await ctx.impd.imps.reconcileImps();

  const imps = await ctx.client.imps.list();

  expect(dead.state).toBe('running');

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['alive', 'running'],
    ['asleep', 'sleeping'],
    ['dead', 'stopped'],
  ]);

  expect(ctx.fake.stops).toStrictEqual([]);
});

test('it keeps an imp running for a read during a lifecycle operation', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const gate = ctx.fake.hold('sleep');
  const sleeping = ctx.client.imps.sleep({ name: 'dev' });

  await gate.reached;

  ctx.fake.alive.clear();

  const during = await ctx.client.imps.get({ name: 'dev' });

  gate.release();

  const after = await sleeping;

  expect(during.state).toBe('running');
  expect(after.state).toBe('sleeping');
});

test('it closes exec sessions with 1012 when impd stops', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/exec`, {
    headers: { authorization: 'Bearer root-token' },
  });

  onTestFinished(() => {
    socket.close();
  });

  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('open', () => {
    opened.resolve();
  });

  socket.addEventListener('close', closed.resolve);

  await opened.promise;

  ctx.impd.api.closeExecSessions();

  const event = await closed.promise;

  expect(event.code).toBe(1012);
});

test('it refuses the socket of an exec ticket for another imp', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'other' });
  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'other' });
  const reply = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'FORBIDDEN' });
});

test('it refuses an exec ticket used once', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'other' });

  const issued = await ctx.client.exec.ticket({ name: 'other' });

  await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  const reused = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(reused).toBe('rejected');
});

test("it keeps the reference an image add's pull resolved in its audit row", async () => {
  const directory = await mkdtemp(join(tmpdir(), 'image-add-audit-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(directory, { hello: 'hi' })],
    repoDigest: `sha256:${'d'.repeat(64)}`,
  });

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    openBuilderExec: (_name, request) => builder.guest.open(request),
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: ctx.config.build.image });

  await ctx.client.images.add({ ref: 'busybox', name: 'box' });

  const details = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, null, 10, null);

    const adds = rows.filter((row) => row.procedure === 'images.add');

    expect(adds).not.toBeEmpty();

    return adds.map((row) => row.detail);
  });

  expect(details).toStrictEqual([`busybox@sha256:${'d'.repeat(64)}`]);
});

test('it audits an exec on a ticket the token asked for as the token', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  const actors = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    const execs = rows.filter((row) => row.procedure === 'exec');

    expect(execs).not.toBeEmpty();

    return execs.map((row) => row.actor);
  });

  expect(actors).toStrictEqual(['token']);
});

test('it audits an imp’s create, sleep, wake and destroy as the token, newest first', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', image: 'ubuntu' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.remove({ name: 'dev' });

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    expect(rows).toHaveLength(4);

    return rows.map((row) => [row.procedure, row.actor]);
  });

  expect(calls).toStrictEqual([
    ['imps.remove', 'token'],
    ['imps.wake', 'token'],
    ['imps.sleep', 'token'],
    ['imps.create', 'token'],
  ]);
});

test('it lets a bearer exec socket start any imp', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  const reply = await tryExecSocket(ctx.port, '', 'other', {
    authorization: 'Bearer root-token',
  });

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

test('it refuses an expired exec ticket', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  ctx.advance(30_000);

  const expired = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(expired).toBe('rejected');
});

test('it refuses the token in the query of /exec', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const reply = await tryExecSocket(ctx.port, 'token=root-token');

  expect(reply).toBe('rejected');
});

test('it refuses a ticket on /tunnel', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });
  const reply = await tryTunnelSocket(ctx.port, `ticket=${issued.ticket}`, {});

  expect(reply).toBe('rejected');
});

test('it takes the bearer header on /tunnel', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const reply = await tryTunnelSocket(ctx.port, '', { authorization: 'Bearer root-token' });

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

test('it refuses a tunnel into an imp to a token without exec', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });
  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read' });

  const reply = await tryTunnelSocket(
    ctx.port,
    '',
    { authorization: `Bearer ${made.secret}` },
    'dev',
  );

  expect(JSON.parse(reply)).toMatchObject({
    type: 'error',
    code: 'FORBIDDEN',
    message: 'token reader may not open a tunnel into imp dev',
  });
});

test('it audits a tunnel open as the token, with the imp and the port', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });
  await tryTunnelSocket(ctx.port, '', { authorization: 'Bearer root-token' }, 'dev');

  const tunnels = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    const opens = rows.filter((row) => row.procedure.startsWith('tunnel'));

    expect(opens).not.toBeEmpty();

    return opens.map((row) => [row.procedure, row.actor]);
  });

  expect(tunnels).toStrictEqual([['tunnel:5432', 'token']]);
});

test('it closes tunnels with 1012 when impd stops', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/tunnel`, {
    headers: { authorization: 'Bearer root-token' },
  });

  onTestFinished(() => {
    socket.close();
  });

  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('open', () => {
    opened.resolve();
  });

  socket.addEventListener('close', closed.resolve);

  await opened.promise;

  ctx.impd.api.closeExecSessions();

  const event = await closed.promise;

  expect(event.code).toBe(1012);
});

test('it refuses an exec ticket for an imp that does not exist', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await expect(ctx.client.exec.ticket({ name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it refuses a wake of an imp in error when restartError is false', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  ctx.fake.queue('boot', 'fail');

  await Promise.allSettled([createReadyImp(ctx.client, { name: 'dev' })]);

  await expect(ctx.client.imps.wake({ name: 'dev', restartError: false })).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'error', allowed: ['running', 'sleeping', 'stopped'] },
  });
});

test('it restarts an imp in error on a wake', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  ctx.fake.queue('boot', 'fail');

  await Promise.allSettled([createReadyImp(ctx.client, { name: 'dev' })]);

  const restarted = await ctx.client.imps.wake({ name: 'dev' });

  expect(restarted.state).toBe('running');
});

test('it records a dashboard session’s calls in the audit log as the dashboard’s', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  ctx.setClock(Date.UTC(2026, 4, 6, 7, 8, 9));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', image: 'ubuntu' });

  const expiresAt = ctx.now() + 60_000;
  const sendDashboardRequest = (request: Request) => ctx.impd.api.app.handle(request);

  const dashboard: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: {
        cookie: `imp_session=${buildSessionValue('root-token', { tokenId: ROOT_TOKEN_ID, expiresAt })}`,
        'sec-fetch-site': 'same-origin',
      },
      fetch: (url, init) => sendDashboardRequest(new Request(url, init)),
    }),
  );

  await dashboard.imps.stop({ name: 'dev' });

  // each audit row lands after its call's answer
  const calls = await waitFor(async () => {
    const listed = await listApiCalls(ctx.db, null, 100, null);

    expect(listed).toHaveLength(2);

    return listed;
  });

  // impd's clock is frozen, so every call takes 0 ms at the same time
  expect(calls).toStrictEqual([
    {
      procedure: 'imps.stop',
      imp: 'dev',
      actor: 'dashboard',
      actorName: 'root',
      at: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
      durationMs: 0,
      outcome: 'ok',
    },
    {
      procedure: 'imps.create',
      imp: 'dev',
      actor: 'token',
      actorName: 'root',
      at: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
      durationMs: 0,
      outcome: 'ok',
    },
  ]);
});

test('it lets a silent call answer late for every hour limit', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'field' });

  const clock = createFakeClock();
  const server = ctx.impd.app.server;

  invariant(server);

  const router = ctx.impd.api.router;

  // Independent of the limits map, so a missing hour deadline cannot skip its own test.
  const expected = [
    ['backups.run', router.backups.run, {}],
    ['backups.restore', router.backups.restore, { name: 'field' }],
    ['backups.check', router.backups.check, {}],
    ['images.add', router.images.add, { ref: 'alpine:3.20' }],
    ['images.build', router.images.build, { contextDir: '/tmp/field', name: 'test-build' }],
    ['system.gc', router.system.gc, {}],
    ['moves.send', router.moves.send, { name: 'field', to: 'orchard' }],
    ['moves.abort', router.moves.abort, { name: 'field' }],
    ['imps.list', router.imps.list, {}],
  ] as const;

  const lifted = new Set<string>();

  const actual = server.timeout.bind(server);

  const deadlines = spyOn(server, 'timeout').mockImplementation((request, seconds) => {
    if (seconds === 0) {
      lifted.add(new URL(request.url).pathname);
    }

    actual(request, seconds);
  });

  onTestFinished(() => {
    deadlines.mockRestore();
  });

  const answering = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const waiting: string[] = [];

  const controllers = new Map<string, AbortController>();

  for (const [procedure, endpoint] of expected) {
    const path = `/rpc/${procedure.replaceAll('.', '/')}`;

    const controller = new AbortController();

    controllers.set(procedure, controller);

    clock.schedule(() => {
      if (!lifted.has(path)) {
        controller.abort();
      }
    }, 30_000);

    const action = spyOn(endpoint['~orpc'], 'handler').mockImplementation(async () => {
      waiting.push(procedure);

      if (waiting.length === expected.length) {
        gate.resolve();
      }

      await answering.promise;

      throw new ImpdError('SERVICE_UNAVAILABLE', { message: 'completed after idle' });
    });

    onTestFinished(() => {
      action.mockRestore();
    });
  }

  onTestFinished(() => {
    answering.resolve();
  });

  const calls = expected.map(async ([procedure, , input]) => {
    const path = `/rpc/${procedure.replaceAll('.', '/')}`;
    const control = controllers.get(procedure);

    invariant(control);

    const response = await fetch(ctx.url + path, {
      method: 'POST',
      signal: control.signal,
      headers: { authorization: 'Bearer root-token', 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });

    return response.text();
  });

  const settled = Promise.allSettled(calls);

  await gate.promise;

  clock.advance(31_000);
  answering.resolve();

  const result = await settled;

  expect(
    expected.slice(0, 8).map(([name]) => PROCEDURE_LIMITS.get(name)?.deadlineMs),
  ).toStrictEqual([24, 24, 24, 6, 6, 1, 6, 1].map((hours) => hours * 3_600_000));

  expect(result.slice(0, 8)).toSatisfyAll(
    (item: PromiseSettledResult<string>) =>
      item.status === 'fulfilled' && item.value.includes('completed after idle'),
  );

  expect(result[8]?.status).toBe('rejected');
});

test('it gives the client the other fields on every imp when snapshot measurements hang', async () => {
  const gate = { paused: false, waiting: 0, release: Promise.withResolvers<void>() };

  onTestFinished(() => {
    gate.release.resolve();
  });

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    beforeVmState: async () => {
      if (gate.paused) {
        gate.waiting += 1;

        await gate.release.promise;
      }
    },
  });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'amber', image: 'base' });
  await createReadyImp(ctx.client, { name: 'blue', image: 'base' });

  await ctx.client.imps.sleep({ name: 'amber' });

  const running = await readImpByName(ctx.db, 'blue');

  invariant(running);

  await startStubInnerAgent(buildTestVmPaths(ctx.dataDir, running.id).vsockSocket, {
    inner: { up: true, restarts: 1 },
  });

  await ctx.impd.idle.runCheck();

  const healthy = await ctx.client.imps.list();

  gate.paused = true;

  const waiting = ctx.client.imps.list();

  await waitFor(() => {
    expect(gate.waiting).toBe(2);
  });

  ctx.advance(2000);

  const views = await waiting;

  gate.release.resolve();

  expect(
    views.map((view) => [
      view.name,
      view.missing,
      view.sessions,
      view.createdAt,
      view.leases,
      view.inner,
    ]),
  ).toStrictEqual([
    [
      'amber',
      ['sessions', 'boot'],
      undefined,
      healthy[0]?.createdAt,
      healthy[0]?.leases,
      undefined,
    ],
    [
      'blue',
      ['sessions', 'boot'],
      undefined,
      healthy[1]?.createdAt,
      healthy[1]?.leases,
      { up: true, restarts: 1 },
    ],
  ]);
});

test('it omits missing from a healthy imp over RPC', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups().cgroups });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'jade', image: 'base' });

  const result = await ctx.client.imps.get({ name: 'jade' });

  expect(result).not.toHaveProperty('missing');
});

test('it keeps the sessions of a visible imp when another scope has an unreadable snapshot', async () => {
  const gate = { active: false, reads: 0 };

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    beforeVmState: () => {
      if (gate.active) {
        gate.reads += 1;
        throw new Error('no snapshot data');
      }

      return Promise.resolve();
    },
  });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'amber', image: 'base' });
  await createReadyImp(ctx.client, { name: 'blue', image: 'base' });

  await ctx.client.imps.sleep({ name: 'amber' });
  await ctx.client.imps.stop({ name: 'blue' });

  const token = await ctx.client.tokens.create({ name: 'limited', scope: 'read', imps: ['blue'] });

  gate.active = true;

  const listed = await ctx.buildClient(token.secret).imps.list();

  expect(gate.reads).toBe(0);

  expect(listed.map((view) => [view.name, view.sessions, view.missing])).toStrictEqual([
    ['blue', 0, undefined],
  ]);
});

test('it fails system.info at the deadline when required session and boot counts hang', async () => {
  const gate = { paused: false, waiting: 0, release: Promise.withResolvers<void>() };

  onTestFinished(() => {
    gate.release.resolve();
  });

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    beforeVmState: async () => {
      if (gate.paused) {
        gate.waiting += 1;

        await gate.release.promise;
      }
    },
  });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'amber', image: 'base' });

  await ctx.client.imps.sleep({ name: 'amber' });

  gate.paused = true;

  const waiting = ctx.client.system.info();

  await waitFor(() => {
    expect(gate.waiting).toBeGreaterThanOrEqual(2);
  });

  ctx.advance(2000);

  await expect(waiting).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  gate.release.resolve();
});
