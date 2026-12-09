import type { Config } from '../config';
import { createTrustBundle } from '../identity/trust/create-trust-bundle';
import type { TrustBundle } from '../identity/trust/create-trust-bundle';
import { createPeerRepository } from '../imp-ops/artifact-sets/create-peer-repository';
import { createSetReads } from '../imp-ops/artifact-sets/create-set-reads';
import { buildPeerRanges } from '../imp-ops/moves/build-peer-ranges';
import type { SetMoveStart } from '../imp-ops/moves/create-set-move-start';
import { createMoveService } from '../imp-ops/moves/move-service';
import type { MoveService, MoveServiceDeps } from '../imp-ops/moves/move-service';
import type { PeerDeps } from '../imp-ops/moves/send-to-peer';
import type { Imps } from '../imps/imps/imp-service';
import type { EgressService } from '../network/egress/egress-service';
import type { ApiAudit } from '../platform/audit/api-audit';
import { createMovePeerHandler } from '../surface/moves/create-move-peer-handler';
import type { MovePeerHandler } from '../surface/moves/create-move-peer-handler';
import { makeConnectMovePeer } from '../surface/moves/make-connect-move-peer';
import { createSleepMemory } from '../vm/sleep/create-sleep-memory';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import type { GovernedImps } from './create-impd-imps';
import type { ImpdStorage } from './create-impd-storage';
import type { PeerRepositoryLink } from './create-peer-repository-link';
import type { ImpdDeps } from './impd-deps';
import type { ImpdHost } from './load-impd-host';

// a caller's commit hook hears each commit after impd's own hook, never in its place
export type ImpdMoveBoundaries = Partial<
  Pick<
    MoveServiceDeps,
    'partBytes' | 'readWarmHost' | 'readTapMac' | 'readNetnsTapMac' | 'onCommitted'
  >
> &
  Omit<PeerDeps, 'signer'>;

export type ImpdMoves = MoveService & MovePeerHandler & Pick<SetMoveStart, 'start'>;

// The trust bundle, which a read of a peer needs: a set of a peer can sit in an operation that a
// restart resumes, so it exists, with the peer repository, before the recovery.
export function createImpdTrust(
  deps: Readonly<ImpdDeps>,
  self: Readonly<Pick<ImpdHost, 'key' | 'sign'>>,
  link: PeerRepositoryLink,
): TrustBundle {
  const trust = createTrustBundle({
    db: deps.db,
    self: { issuer: self.key.kid, key: self.key },
    sign: self.sign,
    now: deps.now ?? Date.now,
  });

  const peerDeps = buildPeerDeps(deps, trust);

  link.attach((target) => createPeerRepository(peerDeps, target));

  return trust;
}

export function createImpdMoves(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<{
    storage: Pick<ImpdStorage, 'storageGate' | 'diskBudget' | 'images'>;
    imps: Imps;
    broker: MoveServiceDeps['grants'];
    egress: EgressService;
    audit: ApiAudit;
    readIdentity: () => HostIdentity;
    trust: Pick<TrustBundle, 'self' | 'sign' | 'readIssuer' | 'watchRemoved'>;
    governed: Pick<GovernedImps, 'artifacts' | 'moveStart' | 'operations'>;
  }>,
  hooks: Readonly<Pick<MoveServiceDeps, 'readTailnetIp' | 'releaseName' | 'onCommitted'>>,
): ImpdMoves {
  const now = deps.now ?? Date.now;
  const boundaries = deps.moves ?? {};
  const peerDeps = buildPeerDeps(deps, parts.trust);
  const signer = peerDeps.signer;

  const service = createMoveService({
    config,
    db: deps.db,
    dataDir: config.dataDir,
    storage: deps.storage,
    storageGate: parts.storage.storageGate,
    diskBudget: parts.storage.diskBudget,
    images: parts.storage.images,
    imps: parts.imps,
    grants: parts.broker,
    egress: parts.egress,
    artifacts: parts.governed.artifacts,
    sleepMemory: createSleepMemory({
      db: deps.db,
      artifacts: parts.governed.artifacts,
      storage: deps.storage,
    }),
    readIdentity: parts.readIdentity,
    ...hooks,
    ...boundaries,
    ...peerDeps,
    connectPeer: makeConnectMovePeer(peerDeps),
    onCommitted: (name) => {
      hooks.onCommitted(name);
      deps.moves?.onCommitted?.(name);
    },
    now,
  });

  const handler = createMovePeerHandler({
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
    now,
  });

  // a host that is no longer trusted loses the streams it has open
  parts.trust.watchRemoved(service.failIssuerSessions);

  return { ...service, respond: handler.respond, start: parts.governed.moveStart.start };
}

type PeerTrust = Pick<TrustBundle, 'self' | 'sign' | 'readIssuer'>;

function buildPeerDeps(deps: Readonly<ImpdDeps>, trust: PeerTrust): PeerDeps {
  const moves = deps.moves;

  return {
    signer: {
      issuer: trust.self.issuer,
      sign: trust.sign,
      readIssuer: trust.readIssuer,
      now: deps.now ?? Date.now,
    },
    ...(moves?.fetch !== undefined && { fetch: moves.fetch }),
    ...(moves?.startPeerDeadline !== undefined && { startPeerDeadline: moves.startPeerDeadline }),
  };
}
