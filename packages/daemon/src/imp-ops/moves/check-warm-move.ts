import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EGRESS_MODE_TRAITS, formatImpRef } from '@impz/api';
import type { WarmHost, WarmMove } from '@impz/api';
import * as z from 'zod';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import { readNetnsTapMac } from '../../host-net/net/read-netns-tap-mac';
import { readTapMac } from '../../host-net/net/tap-devices';
import type { EgressService } from '../../network/egress/egress-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import { listNetworkMembers } from '../../platform/db/list-networks';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readGuestLink } from '../../platform/db/read-guest-link';
import { readSlotLease } from '../../platform/db/read-slot-lease';
import type { SlotLease } from '../../platform/db/slot-lease';
import { ImpdError } from '../../platform/errors/impd-error';
import { readColdBootReason } from '../../vm/runtime';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import { encodeSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import type { SnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import { isSameHash } from './build-ticket-header';
import type { ReceiptBody } from './build-ticket-header';
import type { MoveHeader } from './move-header';
import { MoveRequestError } from './move-request-error';
import { pickGatewayTapMismatch } from './pick-gateway-tap-mismatch';
import { pickWarmLinkRefusal } from './pick-warm-link-refusal';
import { buildWarmMove, collectWarmMismatches } from './read-warm-host';

interface WarmSendDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet'>;
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
  readonly egress: Pick<EgressService, 'readPolicy' | 'readAnswers'>;
  readonly readWarmHost: () => WarmHost;
  readonly readTapMac?: (tap: string) => string | null;
  readonly readNetnsTapMac?: (netns: string, tap: string) => Promise<string | null>;
}

export async function checkWarmMove(
  deps: WarmSendDeps,
  imp: ImpRecord,
  meta: SnapshotMeta,
  target: WarmHost | null,
): Promise<WarmMove> {
  const egress = await deps.egress.readPolicy({ kind: 'resolved', imp });

  const move = buildWarmMove(imp.slot, egress.mode, meta, deps.readWarmHost());

  const mismatches =
    target === null
      ? ['the target does not say what it can load']
      : collectWarmMismatches(move, target);

  mismatches.push(...(await readLocalWarmMismatches(deps, imp, meta)));

  if (mismatches.length > 0) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `${formatImpRef(imp)} cannot move with its memory: ${mismatches.join('; ')}. impz move --stop moves it cold`,
    });
  }

  return move;
}

// What stops this host from sending the imp's memory, whatever the target: the gateway tap, a fork's
// memory, and the private networks.
export async function readLocalWarmMismatches(
  deps: Pick<WarmSendDeps, 'config' | 'db' | 'readTapMac' | 'readNetnsTapMac'>,
  imp: ImpRecord,
  meta: SnapshotMeta,
): Promise<string[]> {
  const mismatches: string[] = [];

  // The guest knows its gateway by this tap's MAC, so the target's tap for
  // the slot must carry the same one.
  const address = deriveSlotAddress(imp.slot, { subnet: deps.config.subnet, portBase: 0 });

  const lease = await readSlotLease(deps.db, { impId: imp.id });
  const tap = await readGatewayTap(deps, lease, address);

  const tapMismatch = pickGatewayTapMismatch(tap);

  if (tapMismatch !== null) {
    mismatches.push(tapMismatch);
  }

  // The memory of a fork holds the source's identity and names the source's disk, which only the
  // fork's own first wake on this host claims and patches.
  if (meta.fork !== undefined) {
    mismatches.push('its memory is a fork whose first wake has not run');
  }

  const members = await listNetworkMembers(deps.db);

  const networks = members
    .filter((member) => member.impId === imp.id)
    .map((member) => member.network);

  if (networks.length > 0) {
    mismatches.push(`it is on private networks (${networks.join(', ')}); impz net leave first`);
  }

  return mismatches;
}

// The tap that carries the guest's gateway MAC: the one in its namespace when its lease has one,
// and the slot's host tap otherwise.
async function readGatewayTap(
  deps: Pick<WarmSendDeps, 'readTapMac' | 'readNetnsTapMac'>,
  lease: Readonly<SlotLease> | null,
  address: Readonly<SlotAddress>,
): Promise<Parameters<typeof pickGatewayTapMismatch>[0]> {
  if (lease?.attachment.kind === 'netns') {
    const mac = await (deps.readNetnsTapMac ?? readNetnsTapMac)(
      lease.attachment.netns,
      lease.attachment.tap,
    );

    return { place: 'netns', name: lease.attachment.tap, mac, gatewayMac: lease.link.gatewayMac };
  }

  return {
    place: 'host',
    name: address.tap,
    mac: (deps.readTapMac ?? readTapMac)(address.tap),
    gatewayMac: address.hostMac,
  };
}

export interface WarmParts {
  readonly meta: SnapshotMeta;
  readonly isDriveIncluded: boolean;

  // where the sleep artifact keeps its files
  readonly vmstate: string;
  readonly memFile: string;
}

export async function readWarmHeader(
  deps: WarmSendDeps,
  imp: ImpRecord,
  warm: WarmParts,
): Promise<NonNullable<MoveHeader['warm']>> {
  const egress = await deps.egress.readPolicy({ kind: 'resolved', imp });
  const lease = await readSlotLease(deps.db, { impId: imp.id });
  const storedLink = await readGuestLink(deps.db, imp.id);

  return {
    move: buildWarmMove(imp.slot, egress.mode, warm.meta, deps.readWarmHost()),
    meta: warm.meta,
    vm: readVmIdentity(deps.storage.resolveImpPaths(imp.id)),
    isDriveIncluded: warm.isDriveIncluded,
    link: lease?.link ?? storedLink,
    answers: EGRESS_MODE_TRAITS[egress.mode].hasAllowList ? deps.egress.readAnswers(imp.slot) : [],
  };
}

interface WarmReceiveDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet' | 'guestNetns'>;
  readonly dataDir: string;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths' | 'openStage'>;
  readonly artifacts: Pick<ArtifactService, 'commitStaged'>;
  readonly egress: Pick<EgressService, 'writeAnswers'>;
  readonly readIdentity: () => HostIdentity;
  readonly readWarmHost: () => WarmHost;
}

export function requireWarmMove(deps: Pick<WarmReceiveDeps, 'readWarmHost'>, move: WarmMove): void {
  const mismatches = collectWarmMismatches(move, deps.readWarmHost());

  if (mismatches.length > 0) {
    throw new MoveRequestError(
      'CONFLICT',
      `this host cannot load the memory: ${mismatches.join('; ')}`,
    );
  }
}

// A guest on the fixed inside link answers only behind a namespace, so a target without them
// refuses it.
export function requireWarmLink(
  deps: Pick<WarmReceiveDeps, 'config'>,
  warm: NonNullable<MoveHeader['warm']>,
): void {
  const address = deriveSlotAddress(warm.move.slot, { subnet: deps.config.subnet, portBase: 0 });

  const refusal = pickWarmLinkRefusal(
    warm.link,
    deps.config.guestNetns !== null,
    buildHostTapLink(address),
  );

  if (refusal !== null) {
    throw new MoveRequestError('CONFLICT', `this host cannot take the guest: ${refusal}`);
  }
}

// Firecracker reopens the drive by the path the snapshot names, so only this
// host's own path for that sha256 is accepted.
export function requireOwnDrivePath(
  deps: Pick<WarmReceiveDeps, 'dataDir'>,
  warm: NonNullable<MoveHeader['warm']>,
): void {
  const path = buildSystemDrivePath(deps.dataDir, warm.meta.systemDrive);
  const named = [warm.meta.systemDrivePath, warm.vm?.systemDrivePath];

  if (named.some((given) => given !== undefined && given !== path)) {
    throw new MoveRequestError('BAD_REQUEST', `the snapshot's drive is not at ${path}`);
  }
}

type ReceivedFile = ReceiptBody['files'][number];

interface WarmFiles {
  readonly impId: string;
  readonly warm: NonNullable<MoveHeader['warm']>;
  readonly readFile: (
    kind: 'system-drive' | 'vmstate' | 'mem',
    path: string,
  ) => Promise<{ sha256: string; bytes: number }>;
  readonly temp: string;
  readonly onFile: (file: ReceivedFile) => void;
}

export async function writeWarmFiles(deps: WarmReceiveDeps, files: WarmFiles): Promise<void> {
  const warm = files.warm;
  const paths = deps.storage.resolveImpPaths(files.impId);

  if (warm.isDriveIncluded) {
    const got = await files.readFile('system-drive', files.temp);

    await writeSystemDrive(deps, files.temp, warm.meta);

    files.onFile({ kind: 'system-drive', sha256: got.sha256, bytes: got.bytes });
  }

  // the files land in a staging folder, and the commit below makes them the imp's sleep artifact
  const operationId = Bun.randomUUIDv7();
  const stageKey = buildSleepStageKey(files.impId, operationId);

  const stage = await deps.storage.openStage(stageKey);

  for (const kind of ['vmstate', 'mem'] as const) {
    const got = await files.readFile(kind, join(stage, kind));

    files.onFile({ kind, sha256: got.sha256, bytes: got.bytes });
  }

  if (warm.vm !== null) {
    writeVmIdentity(paths, warm.vm);
  }

  for (const answer of warm.answers) {
    await deps.egress.writeAnswers(warm.move.slot, answer.names, [answer]);
  }

  const reason = readColdBootReason(warm.meta, deps.readIdentity());

  if (reason !== null) {
    throw new MoveRequestError('CONFLICT', `the memory snapshot cannot load here: ${reason}`);
  }

  await deps.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: files.impId },
    operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: z.json().parse(encodeSnapshotMeta(warm.meta)),
    tag: buildSleepTag(files.impId),
  });
}

// A drive lands under its own sha256, which other snapshots trust, so what
// arrived must hash to the name the snapshot gives it.
async function writeSystemDrive(
  deps: Pick<WarmReceiveDeps, 'dataDir'>,
  temp: string,
  meta: Readonly<SnapshotMeta>,
): Promise<void> {
  const path = buildSystemDrivePath(deps.dataDir, meta.systemDrive);

  const sha256 = await readFileSha256(temp);

  if (!isSameHash(sha256, meta.systemDrive)) {
    throw new MoveRequestError('BAD_REQUEST', 'the system drive does not match its sha256');
  }

  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    renameSync(temp, path);
  }
}

async function readFileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');

  for await (const chunk of Bun.file(path).stream()) {
    hash.update(chunk);
  }

  return hash.digest('hex');
}
