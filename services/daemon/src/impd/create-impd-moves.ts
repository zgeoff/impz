import { getErrorMessage } from '@impz/shared';
import type { Config } from '../config';
import { createSleepMemory } from '../core/life/saved-memory/create-sleep-memory';
import type { PeerDeps } from '../features/moves/peers/send-to-peer';
import { createPeerRepository } from '../features/moves/sets/create-peer-repository';
import { createSetReads } from '../features/moves/sets/create-set-reads';
import { buildPeerRanges } from '../host-net/net/build-peer-ranges';
import { readNetnsTapMac } from '../host-net/net/read-netns-tap-mac';
import { createReadPeerCall } from '../imp-ops/moves/create-read-peer-call';
import { createSetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { SetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { SetMoveStart, SetMoveStartParts } from '../imp-ops/moves/create-set-move-start';
import { createMoveService } from '../imp-ops/moves/move-service';
import type { MoveService, MoveServiceDeps } from '../imp-ops/moves/move-service';
import type { Imps } from '../imps/imps/imp-service';
import { readTrustedIssuer } from '../platform/db/read-trusted-issuer';
import type { StoppableWait } from '../platform/process/create-stoppable-wait';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { PolicyStore } from '../services/network-policy/types';
import type { ImpGrants } from '../services/secrets-and-grants/grants/types';
import { createMovePeerHandler } from '../surface/moves/create-move-peer-handler';
import type { MovePeerHandler } from '../surface/moves/create-move-peer-handler';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import type { GovernedImps, GovernedParts } from './create-impd-imps';
import type { ImpdStorage } from './create-impd-storage';
import type { TrustBundle } from './create-parts';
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

      // the real time that a move's poll or retry waits for a delay it names, which is the delay
      // itself unless a test shortens it; a deadline reads the clock, never this wait
      readonly pickWaitMs: (delayMs: number) => number;
    }
> &
  Omit<PeerDeps, 'signer' | 'readTrustEnd'>;

type TrustedPeerDeps = PeerDeps & Required<Pick<PeerDeps, 'readTrustEnd'>>;

export type ImpdMoves = MoveService & MovePeerHandler & Pick<SetMoveStart, 'start'> & SetMoveSend;

// A set of a peer can sit in an operation that a restart resumes, so the reads of a peer exist
// before the recovery.
export function attachPeerReads(
  config: Config,
  deps: Readonly<ImpdDeps>,
  host: Readonly<{
    self: Pick<ImpdHost, 'key' | 'sign'>;

    // null in a build with no features, which trusts no host
    trust: Pick<TrustBundle, 'readTrustEnd'> | null;
  }>,
  governed: Readonly<{ peerRepositories: PeerRepositoryLink }>,
): TrustedPeerDeps {
  const moves = deps.moves;

  const peer: TrustedPeerDeps = {
    signer: {
      issuer: host.self.key.kid,
      sign: host.self.sign,
      readIssuer: (issuer, queries = deps.db) => readTrustedIssuer(queries, issuer),
      now: deps.clock.now,
    },
    readTrustEnd: host.trust?.readTrustEnd ?? readEndedTrust,
    ...(moves?.fetch !== undefined && { fetch: moves.fetch }),
    ...(moves?.startPeerDeadline !== undefined && { startPeerDeadline: moves.startPeerDeadline }),
  };

  governed.peerRepositories.attach({
    connect: (target) => createPeerRepository(peer, target),
    readCall: createReadPeerCall(deps.db, () => ({
      peer,
      ranges: buildPeerRanges(config.moves.testCidr),
    })),
  });

  return peer;
}

export function createImpdMoves(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<{
    storage: Pick<ImpdStorage, 'diskBudget'>;
    imps: Imps;
    grants: ImpGrants;
    policies: PolicyStore;
    audit: ApiAudit;
    readIdentity: () => HostIdentity;
    peer: TrustedPeerDeps;
    tickets: Parameters<typeof createMovePeerHandler>[0]['tickets'];
    governed: Pick<
      GovernedImps,
      'artifacts' | 'creates' | 'moveStart' | 'moveReceive' | 'operations'
    >;
    movePorts: Pick<GovernedParts, 'moveClaims' | 'moveFileHolds'>;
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
  const peerDeps = parts.peer;
  const signer = peerDeps.signer;

  const sleepMemory = createSleepMemory({
    disk: deps.disk,
    db: deps.db,
    artifacts: parts.governed.artifacts,
    storage: deps.storage,
  });

  const service = createMoveService({
    claims: parts.movePorts.moveClaims,
    fileHolds: parts.movePorts.moveFileHolds,
    config,
    db: deps.db,
    dataDir: config.dataDir,
    storage: deps.storage,
    diskBudget: parts.storage.diskBudget,
    grants: parts.grants,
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

  const handler = createMovePeerHandler({
    tickets: parts.tickets,
    calls: service.peerCalls,
    sends: service.sendCalls,
    sets: {
      readSetReader: service.sendCalls.readSetReader,
      recordRead: service.sendCalls.recordRead,
      reads: createSetReads({ db: deps.db, storage: deps.storage }),
    },
    audit: parts.audit,
    signer,
    readTrustEnd: peerDeps.readTrustEnd,
    now,
  });

  parts.governed.moveStart.attach({
    imps: parts.imps,
    signer,
    peer: peerDeps,
    ranges: buildPeerRanges(config.moves.testCidr),
    requirePeerUrl: service.requirePeerUrl,
    grants: parts.grants,
    policies: parts.policies,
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
    creates: parts.governed.creates,
    grants: parts.grants,
    storage: deps.storage,
    diskBudget: parts.storage.diskBudget,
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

    // The operations of a move over a set wait out the recovery, because their steps need the
    // parts attached above, and they may wait on a peer for as long as the peer is away.
    recover: async () => {
      await service.recover();
      await parts.governed.operations.runDeferred();
    },
    respond: handler.respond,
    start: parts.governed.moveStart.start,
  };
}

function readEndedTrust(issuer: string): ReturnType<TrustBundle['readTrustEnd']> {
  return {
    signal: AbortSignal.abort(new Error(`this build trusts no host, so not ${issuer}`)),
    end: () => {},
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
