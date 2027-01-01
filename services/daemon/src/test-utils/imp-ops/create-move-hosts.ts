import { onTestFinished } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitForMove } from '@impz/client/internal';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd, TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { deriveSlotAddress, parseSubnet } from '../../core/drivers/network/derive-slot-address';
import { GUEST_LINK } from '../../core/drivers/network/guest-link';
import { signPeerAnswer } from '../../features/moves/peers/sign-peer-answer';
import { readMoveFacts } from '../../impd/read-move-facts';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';
import { buildStubCpuCgroups } from '../vm/build-stub-cpu-cgroups';
import { createNamedImageArtifact } from '../vm/create-named-image-artifact';

const SOURCE_PEER = '100.100.0.1';
const TARGET_PEER = '100.100.0.2';
const SOURCE_URL = `http://${SOURCE_PEER}:7070`;
const TARGET_URL = `http://${TARGET_PEER}:7070`;

type Forward = (request: Request) => Promise<Response>;

// sees a call or a read between the hosts, and `forward` hands it on
export type PeerHook = (request: Request, forward: Forward) => Promise<Response>;

export interface MoveHostsOptions {
  // sees each call that the source makes to the target
  readonly hook?: PeerHook;

  // sees each call and each read that the target makes to the source
  readonly targetHook?: PeerHook;

  // Whether an imp may move asleep. Two impds in one process can't share a data folder, which a
  // guest's memory names, so the source hears its own facts from the target.
  readonly isShared?: boolean;
  readonly source?: TestImpdOptions;
  readonly target?: TestImpdOptions;

  // whether the target keeps the grants of an imp that the source sends
  readonly isGrantsKept?: boolean;

  // whether both hosts start on records in which they trust each other already
  readonly isTrusted?: boolean;
}

// a host whose guests can wake on the memory of another
const MEMORY_ENV = { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' };

// One stack releases both hosts, because a throw in one onTestFinished callback skips the
// callbacks after it.
export function setupMoveHosts(options: MoveHostsOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return createMoveHosts(stack, options);
}

// Two whole impds that trust each other, `source` and `target`, with each call between them handed
// over in memory.
export async function createMoveHosts(
  stack: Readonly<AsyncDisposableStack>,
  options: MoveHostsOptions = {},
) {
  const hosts: { source: TestImpd | null; target: TestImpd | null } = {
    source: null,
    target: null,
  };

  const forwardToSource: Forward = (request) => {
    keepOneTime(hosts.source, hosts.target);

    return respond(hosts.source, request, TARGET_PEER);
  };

  const forwardToTarget: Forward = async (request) => {
    keepOneTime(hosts.source, hosts.target);

    const response = await respond(hosts.target, request, SOURCE_PEER);

    invariant(hosts.source !== null && hosts.target !== null);

    return options.isShared === true && response.ok && request.url.endsWith('/move/check')
      ? signSourceFacts(hosts.source, hosts.target, request)
      : response;
  };

  const start = (peerURL: string, own: TestImpdOptions, send: Forward, hook?: PeerHook) =>
    startTestImpd(stack, {
      ...(options.isShared === true && { cgroups: buildStubCpuCgroups().cgroups }),
      ...own,
      env: {
        IMP_PEER_URL: peerURL,
        ...(options.isShared === true && MEMORY_ENV),
        ...own.env,
      },
      boundaries: {
        ...own.boundaries,
        moves: {
          fetch: hook === undefined ? send : (request) => hook(request, send),
          readTapMac: readStubTapMac,
          readNetnsTapMac: () => Promise.resolve(GUEST_LINK.gatewayMac),
          ...own.boundaries?.moves,
        },
      },
    });

  const target = await start(TARGET_URL, options.target ?? {}, forwardToSource, options.targetHook);
  const source = await start(SOURCE_URL, options.source ?? {}, forwardToTarget, options.hook);

  hosts.source = source;
  hosts.target = target;

  const sourceKey = await source.client.hosts.readKey();
  const targetKey = await target.client.hosts.readKey();

  // each host trusts the other's key, as an operator does with impz hosts trust
  if (options.isTrusted !== true) {
    await target.client.hosts.trust({
      name: 'source',
      key: sourceKey.key,
      url: SOURCE_URL,
      ...(options.isGrantsKept !== undefined && { isGrantsKept: options.isGrantsKept }),
    });

    await source.client.hosts.trust({
      name: 'target',
      key: targetKey.key,
      url: TARGET_URL,
      isGrantsKept: true,
    });
  }

  return {
    source,
    target,
    sourceIssuer: sourceKey.issuer,
    targetIssuer: targetKey.issuer,

    // what `impz move` does: it sends the imp, and follows the move to its end
    runMove: (name: string, stop = false) =>
      runMove(source, { name, to: 'target', ...(stop && { stop }) }),
    runMoveBack: (name: string) => runMove(target, { name, to: 'source' }),
  };
}

export type MoveHosts = Awaited<ReturnType<typeof createMoveHosts>>;

export async function createUbuntuImage(
  host: Readonly<Pick<TestImpd, 'createTestImage' | 'dataDir'>>,
): Promise<void> {
  await host.createTestImage('ubuntu');

  writeFileSync(buildImagePaths(host.dataDir, 'sha256:ubuntu').config, '{}');
}

export async function createZfsUbuntuImage(
  host: Readonly<Pick<TestImpd, 'db' | 'dataDir' | 'storage' | 'artifacts'>>,
): Promise<void> {
  await host.storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const stage = join(host.dataDir, 'ubuntu-stage');

  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, 'rootfs.ext4'), 'rootfs');
  writeFileSync(join(stage, 'config.json'), '{}');

  const created = await createNamedImageArtifact(host, {
    name: 'ubuntu',
    ref: 'ubuntu:latest',
    files: {
      kind: 'image',
      origin: null,
      source: { kind: 'files', parts: { disk: join(stage, 'rootfs.ext4') } },
      configPath: join(stage, 'config.json'),
      meta: { ref: 'ubuntu:latest', source: 'oci', arch: readHostGuestArch() },
      sourceDigest: 'sha256:ubuntu',
    },
  });

  invariant(created.kind !== 'refused', 'the ubuntu image was refused');
  rmSync(stage, { recursive: true, force: true });
}

// A test impd's clock runs ahead at each wait of its own, and a host refuses a call that was signed
// at another time. So the host behind catches up before each call.
function keepOneTime(source: TestImpd | null, target: TestImpd | null): void {
  invariant(source !== null && target !== null);

  const aheadMs = source.now() - target.now();

  if (aheadMs > 1000) {
    target.advance(aheadMs);
  } else if (aheadMs < -1000) {
    source.advance(-aheadMs);
  }
}

function respond(host: TestImpd | null, request: Request, from: string): Promise<Response> {
  const moves = host?.moves;

  invariant(moves, 'both hosts run before one calls the other');

  return moves.respond(request, from);
}

// The answer of a target that has each fact of the source, signed by the target.
function signSourceFacts(source: TestImpd, target: TestImpd, request: Request): Promise<Response> {
  const self = target.impd.self;
  const facts = readMoveFacts(source.config, source.readIdentity());

  return signPeerAnswer(
    { issuer: self.key.kid, sign: self.sign, now: target.now },
    { method: request.method, targetUri: request.url, headers: request.headers },
    Response.json({ facts }),
  );
}

// the MAC that impd gives each host tap of the default subnet
function readStubTapMac(tap: string): string {
  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 0 };

  return deriveSlotAddress(Number(tap.slice('imp'.length)), plan).hostMac;
}

// Moves an imp, and rejects with the reason of a move that was given up
async function runMove(
  host: Pick<TestImpd, 'client'>,
  input: Parameters<TestImpd['client']['moves']['send']>[0],
): Promise<{ readonly ticket: string }> {
  const sent = await host.client.moves.send(input);
  const ended = await waitForMove(host.client, sent.ticket);

  if (ended.why !== null) {
    throw Object.assign(new Error(ended.why.message), { code: ended.why.code });
  }

  return sent;
}
