import { EGRESS_MODE_TRAITS, MOVE_RECEIVE_PATH, formatImpRef } from '@impz/api';
import type { WarmHost } from '@impz/api';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { EgressService } from '../../network/egress/egress-service';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { readImageArtifact, updateImageReceivedDigest } from '../../platform/db/create-image';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import { updateImpMove } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { updateMoveSendStep } from '../../platform/db/read-move-send';
import type { StartTimer } from '../../platform/process/start-timer';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { encodeSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import type { SleepMemory } from '../../vm/sleep/types';
import type { MoveMode, StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpGrants } from '../imp-grants';
import type { ImpOpsConfig } from '../imp-ops-config';
import { buildReceivedDigest } from './build-received-digest';
import { MOVE_TICKET_PREFIX, ReceiptSchema, readReceipt } from './build-ticket-header';
import type { ReadonlyReceiptBody, ReceiptBody } from './build-ticket-header';
import { readWarmHeader } from './check-warm-move';
import type { WarmParts } from './check-warm-move';
import { sendInParts } from './create-part-pipe';
import { MOVE_FRAMES, encodeCommand, encodeFile, encodeJsonFrame } from './move-frames';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER } from './move-header';
import type { MoveHeader } from './move-header';
import type { ConnectMovePeer } from './move-peer';
import { OfferRefusalError } from './offer-refusal-error';
import { openMoveParts } from './open-move-parts';
import type { StreamPart } from './open-move-parts';
import type { PeerSigner } from './peer-signer';
import { pickMoveHeaderVersion } from './pick-move-header-version';
import { readMovedLeases, requireLeasesKept } from './read-moved-leases';
import { removeMoveParts } from './remove-move-parts';
import { requireOk } from './require-ok';
import { requireSleepMemory } from './require-sleep-memory';
import { sendToPeer } from './send-to-peer';

interface MoveSendDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet'>;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'resolveImpPaths' | 'openPart'>;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly grants: Pick<ImpGrants, 'listGrantDetails'>;
  readonly egress: Pick<EgressService, 'readPolicy' | 'readAnswers'>;
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;
  readonly connectPeer: ConnectMovePeer;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly startPeerDeadline?: StartTimer;
  readonly signer: PeerSigner;
  readonly partBytes?: number;
  readonly now: () => number;
}

export interface SendTarget {
  readonly peer: string;
  readonly ticket: string;

  // the issuer of the target, which signs each answer
  readonly issuer: string;
  readonly mode: MoveMode;
  readonly isWarm: boolean;
}

interface SendProgress {
  readonly signal: AbortSignal;
  readonly onData: (bytes: number) => void;
}

type SentFile = ReceiptBody['files'][number];

export async function runMoveSend(
  deps: MoveSendDeps,
  imp: ImpRecord,
  target: SendTarget,
  progress: SendProgress,
): Promise<void> {
  const peer = target.peer;
  const ticket = target.ticket;
  const issuer = target.issuer;
  const secret = parseOpaqueToken(MOVE_TICKET_PREFIX, ticket)?.secret ?? '';
  const signal = progress.signal;

  const image =
    imp.imageArtifactId === null
      ? undefined
      : await readImageArtifact(deps.db, imp.imageArtifactId);

  const memory = target.isWarm ? await requireSleepMemory(deps, imp) : null;
  const meta = memory?.meta ?? null;

  const reply = await deps.connectPeer({ peer, ticket, issuer }).offer(
    {
      imageDigest: image?.digest ?? '',
      receivedImageDigest: image?.receivedDigest ?? null,
      ...(meta !== null && { systemDrive: meta.systemDrive }),
    },
    signal,
  );

  if (target.mode === 'zfs' && reply.storage !== 'zfs') {
    throw new Error('the target is not on ZFS any more; prepare the move again');
  }

  if (imp.maxMemoryMib > imp.memoryMib && !reply.keepsMaxMemory) {
    throw new OfferRefusalError(
      "the target's impd predates elastic memory and would drop the imp's max memory; upgrade it first",
    );
  }

  await requireLeasesKept(deps, imp, reply.keepsLeases);

  if (!imp.isBackedUp && !reply.keepsBackupOff) {
    throw new OfferRefusalError(
      "the target's impd predates imps left out of backups and would back this one up; upgrade it first",
    );
  }

  const policy = await deps.egress.readPolicy({ kind: 'resolved', imp });

  if (EGRESS_MODE_TRAITS[policy.mode].isPublic && !reply.keepsPublicEgress) {
    throw new OfferRefusalError(
      "the target's impd predates the public egress policy and would receive the imp as none; upgrade it first",
    );
  }

  const warm =
    memory === null
      ? null
      : {
          meta: memory.meta,
          isDriveIncluded: reply.needsSystemDrive,
          vmstate: memory.vmstate,
          memFile: memory.memFile,
        };

  const opened = await openMoveParts(deps, {
    imp,
    mode: target.mode,
    isImageIncluded: reply.needsImage,
    warm,
  });

  const sent: SentFile[] = [];

  const contentSums = new Map<string, string>();

  try {
    const header = await readHeader(deps, {
      imp,
      isImageIncluded: reply.needsImage,
      streams: opened.streams,
      warm,
    });

    const frames = encodeStream(header, opened.parts, progress.onData, (file, contentSha256) => {
      sent.push(file);

      if (contentSha256 !== null) {
        contentSums.set(file.kind, contentSha256);
      }
    });

    await sendInParts(
      frames,
      async (part, body) => {
        const sentPart = await sendToPeer(deps, {
          peer,
          path: MOVE_RECEIVE_PATH,
          ticket,
          issuer,
          init: {
            body,
            signal,
            extraHeaders: { [MOVE_PART_HEADER]: String(part) },
          },
        });

        await requireOk(sentPart, `part ${String(part)}`);
      },
      deps.partBytes,
    );
  } finally {
    await removeMoveParts(opened);
  }

  const response = await sendToPeer(deps, {
    peer,
    path: MOVE_RECEIVE_PATH,
    ticket,
    issuer,
    init: { signal, extraHeaders: { [MOVE_FINISH_HEADER]: '1' } },
  });

  const answer = await requireOk(response, 'receive');

  const receipt = ReceiptSchema.parse(answer);
  const body = readReceipt(receipt, secret);

  if (body === null) {
    throw new Error('the receipt is not signed with this ticket');
  }

  checkReceiptFiles(body, imp, sent);

  const rootfsSum = contentSums.get('image-rootfs');
  const configSum = contentSums.get('image-config');

  if (image !== undefined && rootfsSum !== undefined && configSum !== undefined) {
    await updateImageReceivedDigest(deps.db, image, buildReceivedDigest(rootfsSum, configSum));
  }

  await updateMoveSendStep(deps.db, imp.id, 'sent', { receipt: JSON.stringify(receipt) });
  await updateImpMove(deps.db, imp.id, 'moved');
}

interface ReadHeaderOptions {
  readonly imp: ImpRecord;
  readonly isImageIncluded: boolean;
  readonly streams: MoveHeader['streams'];
  readonly warm: WarmParts | null;
}

async function readHeader(deps: MoveSendDeps, options: ReadHeaderOptions): Promise<MoveHeader> {
  const imp = options.imp;
  const warm = options.warm;

  const image =
    imp.imageArtifactId === null
      ? undefined
      : await readImageArtifact(deps.db, imp.imageArtifactId);

  if (image === undefined) {
    throw new Error(`${formatImpRef(imp)} has no image row`);
  }

  const listed = await listCheckpoints(deps.db, imp.id);

  const checkpoints = listed.toReversed();

  const egress = await deps.egress.readPolicy({ kind: 'resolved', imp });
  const grants = await deps.grants.listGrantDetails({ kind: 'resolved', imp });
  const leases = await readMovedLeases(deps, imp);

  const warmHeader = warm === null ? null : await readWarmHeader(deps, imp, warm);
  const address = deriveSlotAddress(imp.slot, { subnet: deps.config.subnet, portBase: 0 });

  return {
    version: pickMoveHeaderVersion(warmHeader?.link ?? null, buildHostTapLink(address)),
    imp: {
      id: imp.id,
      name: imp.name,
      clonedDigest: imp.imageDigest,
      vcpus: imp.vcpus,
      memoryMib: imp.memoryMib,
      maxMemoryMib: imp.maxMemoryMib,
      httpPort: imp.httpPort,
      diskBytes: imp.diskBytes,
      cpu: imp.cpu,
      egress: { mode: egress.mode, allow: [...egress.allow] },
      grants: grants.filter((grant) => grant.filter === null).map((grant) => grant.secret),
      filteredGrants: grants.flatMap((grant) =>
        grant.filter === null ? [] : [{ secret: grant.secret, filter: grant.filter }],
      ),
      isIdentityResetPending: imp.isIdentityResetPending,
      isDiskGrowPending: imp.isDiskGrowPending,
      isBackedUp: imp.isBackedUp,
      owner: imp.owner,
      project: imp.project,
      labels: imp.labels,
      coldBoots: await listColdBoots(deps.db, imp.id),
      leases,
    },
    image: {
      name: imp.imageName ?? image.ref,
      ref: image.ref,
      digest: image.digest,
      receivedDigest: image.receivedDigest,
      sizeBytes: image.sizeBytes,
      source: image.source,
      sourceImp: image.sourceImp,
      arch: image.arch,
      isIncluded: options.isImageIncluded,
    },
    checkpoints: checkpoints.map((checkpoint) => ({
      label: checkpoint.label,
      createdAt: checkpoint.createdAt,
      diskBytes: checkpoint.diskBytes,
    })),
    streams: options.streams,
    warm: warmHeader,
  };
}

async function* encodeStream(
  header: Readonly<MoveHeader>,
  parts: readonly StreamPart[],
  onData: (bytes: number) => void,
  onFile: (file: SentFile, contentSha256: string | null) => void,
): AsyncGenerator<Uint8Array, void, undefined> {
  yield encodeJsonFrame(MOVE_FRAMES.header, encodeHeader(header));

  for (const part of parts) {
    let bytes = 0;

    const count = (more: number) => {
      bytes += more;

      onData(more);
    };

    const onSum = (sha256: string, contentSha256: string | null = null) => {
      onFile(
        {
          kind: part.file.kind,
          ...(part.file.index !== undefined && { index: part.file.index }),
          sha256,
          bytes,
        },
        contentSha256,
      );
    };

    yield* part.kind === 'file'
      ? encodeFile(part.path, part.file, count, onSum)
      : encodeCommand(part.open, part.file, count, onSum);
  }

  yield encodeJsonFrame(MOVE_FRAMES.end, {});
}

function encodeHeader(header: Readonly<MoveHeader>): unknown {
  if (header.warm === null) {
    return header;
  }

  return { ...header, warm: { ...header.warm, meta: encodeSnapshotMeta(header.warm.meta) } };
}

function checkReceiptFiles(
  body: ReadonlyReceiptBody,
  imp: Readonly<ImpRecord>,
  sent: readonly Readonly<SentFile>[],
): void {
  const same =
    body.impId === imp.id &&
    body.name === imp.name &&
    body.files.length === sent.length &&
    body.files.every(
      (file, index) =>
        file.kind === sent[index]?.kind &&
        file.index === sent[index].index &&
        file.sha256 === sent[index].sha256 &&
        file.bytes === sent[index].bytes,
    );

  if (!same) {
    throw new Error('the receipt does not match what was sent');
  }
}
