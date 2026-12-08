import type { Config } from '../config';
import type { TrustBundle } from '../identity/trust/create-trust-bundle';
import { createPeerRepository } from '../imp-ops/artifact-sets/create-peer-repository';
import { createSetReads } from '../imp-ops/artifact-sets/create-set-reads';
import { createSetReader } from '../imp-ops/moves/create-set-reader';
import { createMoveService } from '../imp-ops/moves/move-service';
import type { MoveService, MoveServiceDeps } from '../imp-ops/moves/move-service';
import type { PeerSigner } from '../imp-ops/moves/peer-signer';
import type { PeerDeps } from '../imp-ops/moves/send-to-peer';
import type { Imps } from '../imps/imps/imp-service';
import type { EgressService } from '../network/egress/egress-service';
import type { ApiAudit } from '../platform/audit/api-audit';
import { createMovePeerHandler } from '../surface/moves/create-move-peer-handler';
import type { MovePeerHandler } from '../surface/moves/create-move-peer-handler';
import { makeConnectMovePeer } from '../surface/moves/make-connect-move-peer';
import { createSleepMemory } from '../vm/sleep/create-sleep-memory';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import type { ImpdStorage } from './create-impd-storage';
import type { PeerRepositoryLink } from './create-peer-repository-link';
import type { ImpdDeps } from './impd-deps';

// a caller's commit hook hears each commit after impd's own hook, never in its place
export type ImpdMoveBoundaries = Partial<
  Pick<
    MoveServiceDeps,
    'partBytes' | 'readWarmHost' | 'readTapMac' | 'readNetnsTapMac' | 'onCommitted'
  >
> &
  Omit<PeerDeps, 'signer'>;

export type ImpdMoves = MoveService & MovePeerHandler;

export function createImpdMoves(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<{
    storage: Pick<ImpdStorage, 'storageGate' | 'diskBudget' | 'images'>;
    artifacts: ArtifactService;
    imps: Imps;
    broker: MoveServiceDeps['grants'];
    egress: EgressService;
    audit: ApiAudit;
    readIdentity: () => HostIdentity;
    trust: Pick<TrustBundle, 'self' | 'sign' | 'readIssuer' | 'watchRemoved'>;
    peerRepositories: PeerRepositoryLink;
  }>,
  hooks: Readonly<Pick<MoveServiceDeps, 'readTailnetIp' | 'releaseName' | 'onCommitted'>>,
): ImpdMoves {
  const now = deps.now ?? Date.now;
  const { fetch, startPeerDeadline, ...boundaries } = deps.moves ?? {};

  const signer: PeerSigner = {
    issuer: parts.trust.self.issuer,
    sign: parts.trust.sign,
    readIssuer: parts.trust.readIssuer,
    now,
  };

  const peerDeps: PeerDeps = {
    signer,
    ...(fetch !== undefined && { fetch }),
    ...(startPeerDeadline !== undefined && { startPeerDeadline }),
  };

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
    artifacts: parts.artifacts,
    sleepMemory: createSleepMemory({
      db: deps.db,
      artifacts: parts.artifacts,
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
    sets: {
      readSetReader: createSetReader(deps.db),
      reads: createSetReads({ db: deps.db, storage: deps.storage }),
    },
    audit: parts.audit,
    signer,
    now,
  });

  // a host that is no longer trusted loses the streams it has open
  parts.trust.watchRemoved(service.failIssuerSessions);
  parts.peerRepositories.attach((target) => createPeerRepository(peerDeps, target));

  return { ...service, respond: handler.respond };
}
