import type { Config } from '../config';
import type { createSyncedDiskCapture } from '../core/capture/create-synced-disk-capture';
import type { ArtifactService } from '../core/files/artifacts/types';
import type { Files } from '../core/files/types';
import { createSleepMemory } from '../core/life/saved-memory/create-sleep-memory';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { buildPeerRanges } from '../host-net/net/build-peer-ranges';
import { readNetnsTapMac } from '../host-net/net/read-netns-tap-mac';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { waitAbortably } from '../platform/process/wait-abortably';
import type { ApiAudit } from '../services/access/audit/api-audit';
import type { HostIdentity } from '../vm/sleep/vm-identity';
import { applyDeltaStream } from '../vm/storage/apply-delta-stream';
import { DiskDeltaError } from '../vm/storage/disk-delta-error';
import { streamDiskDelta } from '../vm/storage/stream-disk-delta';
import { writeStreamFile } from '../vm/storage/write-stream-file';
import type { TicketHost } from './assemble-moves';
import { buildArrivalHost } from './build-arrival-host';
import type { ArrivalParts } from './build-arrival-host';
import type { CheckpointCore } from './build-checkpoint-deps';
import { buildDepartureHost } from './build-departure-host';
import type { DepartureParts } from './build-departure-host';
import { createArrivedMemory } from './create-arrived-memory';
import { createDepartingMemory } from './create-departing-memory';
import type { DepartingMemoryDeps } from './create-departing-memory';
import type { ImpdStorage } from './create-impd-storage';
import type { createMoveClaims } from './create-move-claims';
import type { createMoveFileHolds } from './create-move-file-holds';
import type { ImpdDeps } from './impd-deps';
import type { ImpdHost } from './load-impd-host';
import { readMoveFacts } from './read-move-facts';

interface TicketHostParts extends Pick<DepartureParts, 'mayMove' | 'releaseName'> {
  readonly policies: DepartureParts['policies'] & DepartingMemoryDeps['policies'];
  readonly core: Pick<CheckpointCore, 'imps' | 'readLegacyQueries' | 'transact' | 'transactions'>;
  readonly self: Pick<ImpdHost, 'sign'>;
  readonly imps: ArrivalParts['imps'] & DepartureParts['imps'];
  readonly checkpoints: ArrivalParts['checkpoints'] & DepartureParts['checkpoints'];
  readonly grants: ArrivalParts['grants'] & DepartureParts['grants'];
  readonly grantCopies: ArrivalParts['grantCopies'];
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly governed: Pick<ArrivalParts, 'creates'> & {
    readonly artifacts: ArtifactService;
    readonly identity: HostIdentity;
  };
  readonly files: Files;
  readonly storage: Pick<ImpdStorage, 'diskUsage' | 'publishingKeys'>;
  readonly movePorts: {
    readonly moveClaims: ReturnType<typeof createMoveClaims>;
    readonly moveFileHolds: ReturnType<typeof createMoveFileHolds>;
  };
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly readTailscale: () => Promise<Pick<TailscaleStatus, 'ip'>>;
}

// What the tickets of moves use of this host
export function wireTicketHost(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: TicketHostParts,
): TicketHost {
  const buildHolder = parts.movePorts.moveFileHolds.buildTicketHolder;
  const boundaries = deps.moves ?? {};
  const pickWaitMs = boundaries.pickWaitMs ?? ((delayMs: number) => delayMs);
  const now = deps.clock.now;
  const testCidr = buildPeerRanges(config.moves.testCidr).testCidr;

  if (testCidr !== null) {
    getImpdLogger('move').warning(
      'IMP_E2E=1 and IMP_MOVE_TEST_CIDR open moves to {testCidr}, off the tailnet',
      { testCidr },
    );
  }

  return {
    imps: wireArrivals(config, deps, parts),
    departures: wireDepartures(config, deps, parts),
    files: parts.files,
    disks: {
      readBlocks: streamDiskDelta,
      readFile: (path) => Bun.file(path).stream(),
      writeBlocks: async (delta, target, diskBytes) => {
        try {
          await applyDeltaStream({ delta, target, diskBytes });
        } catch (error) {
          if (error instanceof DiskDeltaError) {
            return buildRefused('FILES_DIFFER', error.message);
          }

          throw error;
        }

        return null;
      },
      writeFile: writeStreamFile,
    },
    peer: {
      sign: parts.self.sign,
      startTimer: boundaries.startTimer ?? startRealTimer,
      ...(boundaries.fetch !== undefined && { fetch: boundaries.fetch }),
    },
    readPeerUrl: () => readPeerUrl(config, parts.readTailscale),
    recordCall: (call, failure) => {
      // the audit reads its outcome from the code of an error
      const error = isRefused(failure)
        ? new ImpdError(failure.code, { message: failure.message })
        : failure;

      parts.audit.record(
        {
          procedure: `move.${call.step}`,
          actor: { kind: 'host', display: call.host },
          imp: null,
          startedAt: call.startedAtMs,
        },
        error,
      );
    },
    newID: () => Bun.randomUUIDv7(),
    buildClaim: parts.movePorts.moveClaims.buildClaim,
    buildToken: parts.movePorts.moveClaims.buildToken,
    buildHolder,
    takesMoves: config.moves.sets,
    nowMs: now,
    runSoon: (label, work) => {
      deps.background.run(label, work);
    },
    wait: (durationMs, signal) => waitAbortably(pickWaitMs(durationMs), signal),
  };
}

function wireArrivals(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: TicketHostParts,
): TicketHost['imps'] {
  return buildArrivalHost(config, parts.core, {
    db: deps.db,
    now: deps.clock.now,
    imps: parts.imps,
    creates: parts.governed.creates,
    checkpoints: parts.checkpoints,
    grants: parts.grants,
    grantCopies: parts.grantCopies,
    memory: createArrivedMemory({
      db: deps.db,
      dataDir: config.dataDir,
      artifacts: parts.governed.artifacts,
      storage: deps.storage,
      publishingKeys: parts.storage.publishingKeys,
      withRoom: parts.files.withRoom,
      buildHolder: parts.movePorts.moveFileHolds.buildTicketHolder,
    }),
    readIdentity: () => parts.governed.identity,
    onCreated: () => {
      parts.storage.diskUsage.requestRefresh();
    },
  });
}

function wireDepartures(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: TicketHostParts,
): TicketHost['departures'] {
  const artifacts = parts.governed.artifacts;

  return buildDepartureHost(parts.core, {
    db: deps.db,
    guestArch: config.guestArch,
    imps: parts.imps,
    mayMove: parts.mayMove,
    captureDisk: parts.captureDisk,
    storage: deps.storage,
    memory: createDepartingMemory({
      db: deps.db,
      config,
      sleepMemory: createSleepMemory({
        disk: deps.disk,
        db: deps.db,
        artifacts,
        storage: deps.storage,
      }),
      artifacts,
      storage: deps.storage,
      policies: parts.policies,
      readFacts: () => readMoveFacts(config, parts.governed.identity),
      readTapMac: deps.moves?.readTapMac,
      readNetnsTapMac:
        deps.moves?.readNetnsTapMac ??
        ((netns, tap) => readNetnsTapMac(netns, tap, deps.runCommand)),
    }),
    checkpoints: parts.checkpoints,
    grants: parts.grants,
    policies: parts.policies,
    releaseName: parts.releaseName,
  });
}

// where another host calls this one, which is what each call is signed for
async function readPeerUrl(
  config: Pick<Config, 'apiPort' | 'moves'>,
  readTailscale: TicketHostParts['readTailscale'],
): Promise<string | Refused> {
  if (config.moves.peerUrl !== null) {
    return config.moves.peerUrl;
  }

  const status = await readTailscale();

  return status.ip === null
    ? buildRefused(
        'PRECONDITION_FAILED',
        'this host is not on the tailnet, and IMP_PEER_URL is unset: it cannot receive moves',
      )
    : `http://${status.ip}:${String(config.apiPort)}`;
}
