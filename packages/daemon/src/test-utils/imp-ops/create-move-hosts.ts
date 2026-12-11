import { onTestFinished } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseImpRef } from '@impz/api';
import type { MoveStatus } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd, TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import { readWarmHost } from '../../imp-ops/moves/read-warm-host';
import { signPeerAnswer } from '../../imp-ops/moves/sign-peer-answer';
import { signPeerRequest } from '../../imp-ops/moves/sign-peer-request';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import type { StartTimer } from '../../platform/process/start-timer';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';

// a move needs the target's peer URL to be a literal tailnet address
export const TARGET_URL = 'http://100.100.0.2:7070';
export const SOURCE_PEER = '100.100.0.1';
const SOURCE_URL = 'http://100.100.0.1:7070';
const TARGET_PEER = '100.100.0.2';

interface MoveHookHosts {
  readonly target: Readonly<Pick<TestImpd, 'advance' | 'config' | 'db'>>;
  readonly sourceApp: Readonly<Pick<TestImpd, 'client'>>;

  // The target's answer signed anew, for a hook that changes what the target answered. It signs
  // for the request that the target last received.
  readonly signAnswer: (response: Response) => Promise<Response>;

  // A request handed to the target as it is, with no new signature, for a hook that tampers with
  // a request after it was signed.
  readonly respond: (request: Request) => Promise<Response>;
}

// A replacement request is signed anew by the source, as a source that sent it would have.
export type FetchHook = (
  request: Request,
  forward: (replacement?: Request) => Promise<Response>,
  hosts: Readonly<MoveHookHosts>,
) => Promise<Response>;

// A call that the receiver makes to the sender, such as a read of a set or an `accept`. `forward`
// hands a request to the sender as the receiver signed it.
export type ReceiverHook = (
  request: Request,
  forward: (request: Request) => Promise<Response>,
) => Promise<Response>;

export interface MoveHostsOptions {
  readonly hook?: FetchHook;

  // sees each call that the target makes to the source, as `hook` sees each one the other way
  readonly receiverHook?: ReceiverHook;
  readonly startPeerDeadline?: StartTimer;
  readonly partBytes?: number;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;

  // Two impds in one process cannot share a data dir as a warm move needs, so both hosts
  // report the target's warm facts and the source's VMs open the target's system drive path.
  readonly isShared?: boolean;
  readonly source?: TestImpdOptions;
  readonly target?: TestImpdOptions;

  // whether the target trusts the source with `--grants`, so a set keeps its imp's grants
  readonly isGrantsKept?: boolean;

  // a move on a real pool takes seconds
  readonly moveTimeoutMs?: number;
}

// One stack releases both hosts, because a throw in one onTestFinished callback skips the
// callbacks after it.
export function setupMoveHosts(options: MoveHostsOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return createMoveHosts(stack, options);
}

export async function createMoveHosts(
  stack: Readonly<AsyncDisposableStack>,
  options: MoveHostsOptions = {},
) {
  const commits: string[] = [];
  const back: { source: TestImpd | null } = { source: null };

  const sendToSource = (request: Request): Promise<Response> => {
    invariant(back.source);

    return back.source.moves.respond(request, TARGET_PEER);
  };

  const receiverHook = options.receiverHook;

  const target = await startTestImpd(stack, {
    ...options.target,
    env: { IMP_PEER_URL: TARGET_URL, ...options.target?.env },
    boundaries: {
      ...options.target?.boundaries,
      moves: {
        fetch:
          receiverHook === undefined
            ? sendToSource
            : (request) => receiverHook(request, sendToSource),
        ...options.target?.boundaries?.moves,
        onCommitted: (name) => {
          commits.push(name);
        },
      },
    },
  });

  const facts = readWarmHost(target.config, target.readIdentity(), target.storage.kind);
  const shared = options.isShared === true ? { readWarmHost: () => facts } : {};
  const slotPlan = { subnet: target.config.subnet, portBase: 0 };
  const targetNow = () => target.now();
  const last: { original: Request | null } = { original: null };

  // the target's answer signed for the request that the source sent, whatever request the target
  // received in its place
  const signAnswerFor = (original: Request, response: Response): Promise<Response> =>
    signPeerAnswer(
      { issuer: target.impd.trust.self.issuer, sign: target.impd.trust.sign, now: targetNow },
      { method: 'POST', targetUri: original.url, headers: original.headers },
      response,
    );

  // A source whose clock was not advanced as the target's was signs a request that the target
  // reads as stale, so the hosts keep one time for a request that went through a hook.
  const signAsSource = async (request: Request): Promise<Request> => {
    const buffer = await request.arrayBuffer();

    const bytes = new Uint8Array(buffer);

    const headers: Record<string, string> = {};

    for (const [name, value] of request.headers) {
      if (!['signature', 'signature-input', 'content-digest'].includes(name)) {
        headers[name] = value;
      }
    }

    const signed = signPeerRequest(
      {
        issuer: source.impd.trust.self.issuer,
        sign: source.impd.trust.sign,
        now: targetNow,
      },
      { url: request.url, headers, bytes: bytes.length > 0 ? bytes : undefined },
    );

    return new Request(request.url, {
      method: 'POST',
      headers: signed,
      ...(bytes.length > 0 && { body: bytes }),
      signal: request.signal,
    });
  };

  const hook = options.hook;
  const built: { hosts: MoveHookHosts | null } = { hosts: null };

  const runHook = (request: Request, call: FetchHook): Promise<Response> => {
    invariant(built.hosts);

    last.original = request;

    return call(request, (replacement) => forwardToTarget(request, replacement), built.hosts);
  };

  const forwardToTarget = async (original: Request, replacement?: Request): Promise<Response> => {
    last.original = original;

    const sent =
      replacement === undefined ? await keepInWindow(original) : await signAsSource(replacement);

    const response = await target.moves.respond(sent, SOURCE_PEER);

    return sent === original ? response : signAnswerFor(original, response);
  };

  const keepInWindow = (request: Request): Promise<Request> => {
    const created = /created=(?<seconds>\d+)/u.exec(request.headers.get('signature-input') ?? '');
    const seconds = Number(created?.groups?.['seconds'] ?? '0');

    return Math.abs(targetNow() - seconds * 1000) > 30_000
      ? signAsSource(request)
      : Promise.resolve(request);
  };

  const sendSourceRequest = (request: Request) =>
    hook === undefined ? forwardToTarget(request) : runHook(request, hook);

  const source = await startTestImpd(stack, {
    ...options.source,
    env: { IMP_PEER_URL: SOURCE_URL, ...options.source?.env },
    boundaries: {
      ...options.source?.boundaries,
      moves: {
        ...shared,
        readTapMac:
          options.readTapMac ??
          ((tap) => deriveSlotAddress(Number(tap.slice('imp'.length)), slotPlan).hostMac),
        readNetnsTapMac: options.readNetnsTapMac ?? (() => Promise.resolve(GUEST_LINK.gatewayMac)),
        fetch: sendSourceRequest,
        ...(options.startPeerDeadline !== undefined && {
          startPeerDeadline: options.startPeerDeadline,
        }),
        ...(options.partBytes !== undefined && { partBytes: options.partBytes }),
      },
    },
  });

  if (options.isShared === true) {
    await source.restartImpd({
      ...source.readIdentity(),
      systemDrivePath: target.readIdentity().systemDrivePath,
    });
  }

  const sourceApp = { client: source.client };
  const targetApp = { client: target.client };

  built.hosts = {
    target,
    sourceApp,
    respond: (request) => target.moves.respond(request, SOURCE_PEER),
    signAnswer: (response) => {
      invariant(last.original);

      return signAnswerFor(last.original, response);
    },
  };

  back.source = source;

  // each host trusts the other's key, as an operator does with impz host trust
  const sourceKey = await source.client.hosts.readKey();
  const targetKey = await target.client.hosts.readKey();

  await target.client.hosts.trust({
    name: 'source',
    key: sourceKey.key,
    url: SOURCE_URL,
    ...(options.isGrantsKept !== undefined && { isGrantsKept: options.isGrantsKept }),
  });

  await source.client.hosts.trust({ name: 'target', key: targetKey.key, url: TARGET_URL });

  const issuers = new Map([
    [source, sourceKey.issuer],
    [target, targetKey.issuer],
  ]);

  const waitForMoveFrom = (from: Readonly<TestImpd>, name: string): Promise<MoveStatus> =>
    waitFor(
      async () => {
        const status = await from.client.moves.status({ name });

        if (!status.isDone && status.error === null) {
          throw new Error(`the move of ${name} never ended`);
        }

        return status;
      },
      { timeoutMs: options.moveTimeoutMs ?? 5000 },
    );

  const waitForMove = (name: string): Promise<MoveStatus> => waitForMoveFrom(source, name);

  // the steps `impz move` runs, where a stop forces as `--stop` does
  const runMoveBetween = async (
    from: Readonly<TestImpd>,
    to: Readonly<TestImpd>,
    name: string,
    stop: boolean,
  ): Promise<MoveStatus> => {
    const info = await to.client.system.info();
    const targetFacts = await to.client.moves.facts();

    const plan = await from.client.moves.prepare({
      name,
      stop,
      ...(stop && { force: true }),
      targetStorage: info.storage.backend,
      target: targetFacts,
    });

    // the ticket holds the imp's plain name, which its project does not change
    const ref = parseImpRef(name);
    const fromIssuer = issuers.get(from);
    const toIssuer = issuers.get(to);

    invariant(fromIssuer !== undefined && toIssuer !== undefined);

    const imp = await from.client.imps.get({ name });

    const ticket = await to.client.moves.receive({
      name: ref?.kind === 'name' ? ref.name : name,
      project: imp.project ?? null,
      from: fromIssuer,
      bytes: plan.bytes,
      ...(plan.warm !== null && { warm: plan.warm }),
    });

    await from.client.moves.send({
      name,
      to: ticket.peerUrl,
      ticket: ticket.ticket,
      peer: toIssuer,
    });

    return waitForMoveFrom(from, name);
  };

  const runMove = (name: string, stop = false): Promise<MoveStatus> =>
    runMoveBetween(source, target, name, stop);

  const runMoveBack = (name: string): Promise<MoveStatus> =>
    runMoveBetween(target, source, name, false);

  return {
    source,
    target,
    sourceApp,
    targetApp,
    commits,

    // for a test that calls a hook itself
    forwardToTarget,
    get hookHosts(): Readonly<MoveHookHosts> {
      invariant(built.hosts);

      return built.hosts;
    },
    sourceIssuer: sourceKey.issuer,
    targetIssuer: targetKey.issuer,
    runMove,
    runMoveBack,
    waitForMove,
  };
}

export async function createUbuntuImage(
  host: Readonly<Pick<TestImpd, 'createTestImage' | 'dataDir'>>,
): Promise<void> {
  await host.createTestImage('ubuntu');

  writeFileSync(buildImagePaths(host.dataDir, 'sha256:ubuntu').config, '{}');
}

export async function createZfsUbuntuImage(
  host: Readonly<Pick<TestImpd, 'dataDir' | 'storage' | 'artifacts'>>,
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

  const created = await host.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'files', parts: { disk: join(stage, 'rootfs.ext4') } },
    configPath: join(stage, 'config.json'),
    meta: { ref: 'ubuntu:latest', source: 'oci', arch: readHostGuestArch() },
    sourceDigest: 'sha256:ubuntu',
    tag: { scope: 'images', name: 'ubuntu' },
    tagRef: 'ubuntu:latest',
  });

  invariant(created.kind !== 'refused', 'the ubuntu image was refused');
  rmSync(stage, { recursive: true, force: true });
}
