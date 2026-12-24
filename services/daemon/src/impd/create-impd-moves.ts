import { getErrorMessage } from '@impz/shared';
import type { Config } from '../config';
import { readNetnsTapMac } from '../host-net/net/read-netns-tap-mac';
import { createTrustBundle } from '../identity/trust/create-trust-bundle';
import type { TrustBundle } from '../identity/trust/create-trust-bundle';
import { createPeerRepository } from '../imp-ops/artifact-sets/create-peer-repository';
import { createSetReads } from '../imp-ops/artifact-sets/create-set-reads';
import { buildPeerRanges } from '../imp-ops/moves/build-peer-ranges';
import { createReadPeerCall } from '../imp-ops/moves/create-read-peer-call';
import { createSetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { SetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { SetMoveStart, SetMoveStartParts } from '../imp-ops/moves/create-set-move-start';
import { createMoveService } from '../imp-ops/moves/move-service';
import type { MoveService, MoveServiceDeps } from '../imp-ops/moves/move-service';
import type { PeerDeps } from '../imp-ops/moves/send-to-peer';
import type { SetMoveReceiveParts } from '../imp-ops/moves/types';
import type { Imps } from '../imps/imps/imp-service';
import type { EgressService } from '../network/egress/egress-service';
import type { ApiAudit } from '../platform/audit/api-audit';
import type { StoppableWait } from '../platform/process/create-stoppable-wait';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { createMovePeerHandler } from '../surface/moves/create-move-peer-handler';
import type { MovePeerHandler } from '../surface/moves/create-move-peer-handler';
import { createSleepMemory } from '../vm/sleep/create-sleep-memory';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { createCoreMoves } from './create-core-moves';
import type { GovernedImps } from './create-impd-imps';
import type { ImpdStorage } from './create-impd-storage';
import type { PeerRepositoryLink } from './create-peer-repository-link';
import type { ImpdDeps } from './impd-deps';
import type { ImpdHost } from './load-impd-host';

// a caller's commit hook hears each commit after impd's own hook, never in its place
export type ImpdMoveBoundaries = Partial<
  Pick<MoveServiceDeps, 'readWarmHost'> &
    Pick<SetMoveStartParts, 'readTapMac' | 'readNetnsTapMac'> & {
      readonly onCommitted: (name: string) => void;

      // the most checkpoints that a move from this host carries, which is 4096 unless a test
      // sets a small limit
      readonly maxCheckpoints: number;

      // the most artifacts that a bounded fetch takes, which is 64 unless a test sets a small limit
      readonly maxBoundedManifests: number;

      // whether `moves.send` goes through the core, which only a test asks for
      readonly isThroughCore: boolean;

      // the real time that a move's poll or retry waits for a delay it names, which is the delay
      // itself unless a test shortens it; a deadline reads the clock, never this wait
      readonly pickWaitMs: (delayMs: number) => number;
    }
> &
  Omit<PeerDeps, 'signer'>;

export type ImpdMoves = MoveService & MovePeerHandler & Pick<SetMoveStart, 'start'> & SetMoveSend;

// The trust bundle, which a read of a peer needs: a set of a peer can sit in an operation that a
// restart resumes, so it exists, with the peer repository, before the recovery.
export function createImpdTrust(
  config: Config,
  deps: Readonly<ImpdDeps>,
  self: Readonly<Pick<ImpdHost, 'key' | 'sign'>>,
  link: PeerRepositoryLink,
): TrustBundle {
  const trust = createTrustBundle({
    db: deps.db,
    self: { issuer: self.key.kid, key: self.key },
    sign: self.sign,
    now: deps.clock.now,
  });

  const peerDeps = buildPeerDeps(deps, trust);
  const readParts = () => ({ peer: peerDeps, ranges: buildPeerRanges(config.moves.testCidr) });

  link.attach({
    connect: (target) => createPeerRepository(peerDeps, target),
    readCall: createReadPeerCall(deps.db, readParts),
  });

  return trust;
}

export function createImpdMoves(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<{
    storage: Pick<ImpdStorage, 'storageGate' | 'diskBudget' | 'images'>;
    imps: Imps;
    broker: SetMoveStartParts['grants'] & SetMoveReceiveParts['grants'];
    egress: EgressService;
    audit: ApiAudit;
    readIdentity: () => HostIdentity;
    trust: Pick<TrustBundle, 'self' | 'sign' | 'readIssuer'>;
    governed: Pick<GovernedImps, 'artifacts' | 'moveStart' | 'moveReceive' | 'operations'>;
    wait: StoppableWait['wait'];
  }>,
  hooks: Readonly<
    Pick<MoveServiceDeps, 'readTailnetIp' | 'releaseName'> & {
      onCommitted: (name: string) => void;
    }
  >,
): ImpdMoves {
  const now = deps.clock.now;
  const boundaries = deps.moves ?? {};
  const pickWaitMs = boundaries.pickWaitMs ?? ((delayMs: number) => delayMs);
  const peerDeps = buildPeerDeps(deps, parts.trust);
  const signer = peerDeps.signer;

  const sleepMemory = createSleepMemory({
    db: deps.db,
    artifacts: parts.governed.artifacts,
    storage: deps.storage,
  });

  const service = createMoveService({
    config,
    db: deps.db,
    dataDir: config.dataDir,
    storage: deps.storage,
    diskBudget: parts.storage.diskBudget,
    imps: parts.imps,
    signer,
    readIdentity: parts.readIdentity,
    readTailnetIp: hooks.readTailnetIp,
    releaseName: hooks.releaseName,
    ...(boundaries.readWarmHost !== undefined && { readWarmHost: boundaries.readWarmHost }),
    onSetOpened: (ticketId) => {
      deps.background.run('start the receive of a set', () =>
        startSetReceive(parts.governed, ticketId),
      );
    },
    now,
  });

  const wait: StoppableWait['wait'] = (durationMs, signal) =>
    parts.wait(pickWaitMs(durationMs), signal);

  const coreMoves =
    boundaries.isThroughCore === true
      ? createCoreMoves(deps, {
          storage: parts.storage,
          imps: parts.imps,
          governed: parts.governed,
          peer: peerDeps,
          ranges: buildPeerRanges(config.moves.testCidr),
          wait,
        })
      : null;

  const handler = createMovePeerHandler({
    tickets: coreMoves?.calls ?? null,
    calls: service.peerCalls,
    sends: service.sendCalls,
    sets: {
      readSetReader: service.sendCalls.readSetReader,
      recordRead: service.sendCalls.recordRead,
      reads: createSetReads({ db: deps.db, storage: deps.storage }),
    },
    audit: parts.audit,
    signer,
    now,
  });

  parts.governed.moveStart.attach({
    imps: parts.imps,
    signer,
    peer: peerDeps,
    ranges: buildPeerRanges(config.moves.testCidr),
    requirePeerUrl: service.requirePeerUrl,
    grants: parts.broker,
    egress: parts.egress,
    record: service.recordSendTicketHash,
    config,
    dataDir: config.dataDir,
    sleepMemory,
    readWarmHost: service.readFacts,
    ...(boundaries.readTapMac !== undefined && { readTapMac: boundaries.readTapMac }),
    readNetnsTapMac:
      boundaries.readNetnsTapMac ?? ((netns, tap) => readNetnsTapMac(netns, tap, deps.runCommand)),
    now,
  });

  parts.governed.moveReceive.attach({
    imps: parts.imps,
    grants: parts.broker,
    storage: deps.storage,
    diskBudget: parts.storage.diskBudget,
    images: parts.storage.images,
    peer: peerDeps,
    ranges: buildPeerRanges(config.moves.testCidr),
    config,
    dataDir: config.dataDir,
    readIdentity: parts.readIdentity,
    readWarmHost: service.readFacts,
    sleepMemory,
    onCommitted: (name) => {
      hooks.onCommitted(name);
      deps.moves?.onCommitted?.(name);
    },
    wait: (durationMs, signal) => parts.wait(pickWaitMs(durationMs), signal),
    now,
  });

  const setSend = createSetMoveSend({
    db: deps.db,
    start: parts.governed.moveStart.start,
    isEnabled: config.moves.sets,
    wait: (durationMs) => parts.wait(pickWaitMs(durationMs)),
  });

  return {
    ...service,
    ...setSend,
    ...(coreMoves !== null && {
      sendSet: coreMoves.sendSet,
      readStatus: coreMoves.readStatus,
      abort: coreMoves.abort,
    }),

    // The operations of a move over a set wait out the recovery, because their steps need the
    // parts attached above, and they may wait on a peer for as long as the peer is away.
    recover: async () => {
      await service.recover();
      await coreMoves?.start();
      await parts.governed.operations.runDeferred();
    },
    respond: handler.respond,
    start: parts.governed.moveStart.start,
  };
}

type PeerTrust = Pick<TrustBundle, 'self' | 'sign' | 'readIssuer'>;

function buildPeerDeps(deps: Readonly<ImpdDeps>, trust: PeerTrust): PeerDeps {
  const moves = deps.moves;

  return {
    signer: {
      issuer: trust.self.issuer,
      sign: trust.sign,
      readIssuer: trust.readIssuer,
      now: deps.clock.now,
    },
    ...(moves?.fetch !== undefined && { fetch: moves.fetch }),
    ...(moves?.startPeerDeadline !== undefined && { startPeerDeadline: moves.startPeerDeadline }),
  };
}

async function startSetReceive(
  governed: Pick<GovernedImps, 'moveReceive' | 'operations'>,
  ticketId: string,
): Promise<void> {
  try {
    await governed.moveReceive.begin(governed.operations, ticketId);
  } catch (error) {
    getImpdLogger('move').warning('the receive of {ticket} did not start: {error}', {
      ticket: ticketId,
      error: getErrorMessage(error),
    });
  }
}
