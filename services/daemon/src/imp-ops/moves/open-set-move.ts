import { existsSync } from 'node:fs';
import type { MoveOpen, MoveOpenReply, MoveOpenWarm, WarmHost } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { MOVE_TICKET_PREFIX } from '../../features/moves/peers/build-ticket-header';
import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import type { Imps } from '../../imps/imps/imp-service';
import { formatAddressRefusal } from '../../platform/db/find-address-refusal';
import type { ImpDatabase } from '../../platform/db/open-database';
import { probeSlotFree } from '../../platform/db/probe-slot-free';
import { readAddressRefusal } from '../../platform/db/read-address-refusal';
import { countLiveSetTickets, writeMoveTicket } from '../../platform/db/read-move-ticket';
import { writePeerNonceIn } from '../../platform/db/write-peer-nonce';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { mintOpaqueToken } from '../../platform/secrets/mint-opaque-token';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import { MoveRequestError } from './move-request-error';
import type { MoveTicketWarm } from './move-ticket-warm';
import { pickSetMoveFormat } from './pick-set-move-format';
import { collectWarmMismatches } from './read-warm-host';
import { requireSigningKey } from './require-signing-key';
import { roundToBlocks } from './round-to-blocks';
import type { PeerCaller } from './types';

// how long a set ticket waits for the receiver's first read of its set
const SET_FIRST_READ_MS = 30 * 60 * 1000;

// the set tickets that one sender, and all senders together, may hold at once
const SET_TICKETS_PER_ISSUER = 8;
const SET_TICKETS_PER_HOST = 32;

export interface OpenSetMoveDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'requireFreeName'>;
  readonly diskBudget: Pick<DiskBudget, 'checkRoom'>;
  readonly signer: Pick<PeerSigner, 'readIssuer'>;
  readonly isEnabled: boolean;
  readonly dataDir: string;
  readonly readWarmHost: () => WarmHost;

  // whether this host runs guests in a jail and a namespace, which a guest restored from received
  // memory needs
  readonly isMemoryReceivable: boolean;

  // whether this host can receive a disk as a `zfs send` stream, which only a ZFS backend can
  readonly isStreamReceivable: boolean;
  readonly now: () => number;
}

export interface OpenSetMoveCall {
  readonly caller: PeerCaller;

  // what the request's signature says of itself; its nonce is claimed with the ticket
  readonly claim: Readonly<{ nonce: string; createdAtMs: number }>;
  readonly input: MoveOpen;
}

// Mints the ticket for a move that a trusted sender opens, which reads a set and never a stream.
// The nonce, the check of the signing key, the bounds and the ticket go in one transaction. A
// refusal tells the sender its cause and no more: the detail goes to the log.
export async function openSetMove(
  deps: OpenSetMoveDeps,
  call: Readonly<OpenSetMoveCall>,
): Promise<MoveOpenReply> {
  if (!deps.isEnabled) {
    throw refuse('off', 'IMP_MOVE_SETS is off');
  }

  await requireFreeName(deps, call.input);

  const warm =
    call.input.warm === undefined ? null : requireWarm(deps, call.input, call.input.warm);

  const driveBytes = warm?.isDriveNeeded === true ? roundToBlocks(warm.driveBytes) : 0;
  const picked = pickSetMoveFormat(deps.isStreamReceivable, call.input);

  if (picked === null) {
    throw refuse('format', `this host takes none of the forms [${call.input.formats.join(', ')}]`);
  }

  // The imp's disk clones the staged disk, so the disk's data takes room once. A replay writes each
  // delta again while the fetched deltas still sit on disk, so they take room twice. The check
  // holds nothing: the receive holds the room from its fetch through the replay.
  const bytes = picked.bytes + driveBytes + 2 * call.input.checkpointBytes;

  try {
    await deps.diskBudget.checkRoom(bytes);
  } catch (error) {
    throw refuse('room', getErrorMessage(error), error);
  }

  const created = mintOpaqueToken(MOVE_TICKET_PREFIX);

  const outcome = await deps.db.transaction().execute(async (trx) => {
    const at = deps.now();

    const nonce = await writePeerNonceIn(
      trx,
      { issuer: call.caller.issuer, nonce: call.claim.nonce, createdAtMs: call.claim.createdAtMs },
      at,
    );

    if (nonce !== 'written') {
      return { kind: 'nonce' as const, nonce };
    }

    await requireSigningKey(deps.signer, trx, call.caller);

    const mine = await countLiveSetTickets(trx, at, call.caller.issuer);
    const all = await countLiveSetTickets(trx, at, null);

    if (mine >= SET_TICKETS_PER_ISSUER || all >= SET_TICKETS_PER_HOST) {
      return { kind: 'many' as const, mine, all };
    }

    const slot = call.input.warm?.move.slot ?? null;

    if (slot !== null && !(await probeSlotFree(trx, slot, at))) {
      return { kind: 'slot' as const, slot };
    }

    await writeMoveTicket(trx, {
      id: created.id,
      secret_sha256: hashSecret(created.secret).toString('hex'),
      kind: 'set',
      set_secret: created.secret,
      name: call.input.name,
      bytes,
      disk_bytes: call.input.diskBytes,
      format: picked.format,
      stream_bytes: picked.streamBytes,
      checkpoints: call.input.checkpoints,
      checkpoint_bytes: call.input.checkpointBytes,
      max_checkpoint_disk_bytes: call.input.maxCheckpointDiskBytes,
      imp_id: null,
      issued_at: at,
      stream_by: at + SET_FIRST_READ_MS,
      stream_used_at: null,
      receipt: null,
      commit_until: null,
      committed_at: null,
      slot,
      warm: warm === null ? null : JSON.stringify(warm),
      peer_issuer: call.caller.issuer,
      project: call.input.project,
    });

    return { kind: 'minted' as const, firstReadByMs: at + SET_FIRST_READ_MS };
  });

  if (outcome.kind === 'nonce') {
    throw refuse('nonce', `the request's nonce was refused: ${outcome.nonce}`);
  }

  if (outcome.kind === 'slot') {
    throw refuseWarm(
      `slot ${String(outcome.slot)}, which ${call.input.name}'s memory needs, is taken here`,
    );
  }

  if (outcome.kind === 'many') {
    throw refuse(
      'many',
      `${call.caller.issuer} holds ${String(outcome.mine)} open set tickets, ${String(outcome.all)} in all`,
    );
  }

  getImpdLogger('move').info('opened a move over a set for {name} from {issuer} as {format}', {
    name: call.input.name,
    issuer: call.caller.issuer,
    format: picked.format,
  });

  return {
    ticket: created.text,
    firstReadByMs: outcome.firstReadByMs,
    needsSystemDrive: warm?.isDriveNeeded ?? false,
    format: picked.format,
  };
}

const REFUSALS = {
  off: ['PRECONDITION_FAILED', 'this host does not take moves over sets'],
  name: ['CONFLICT', 'the name of this move is in use on this host'],
  room: ['DISK_FULL', 'this host has no room for this move'],
  many: ['TOO_MANY_REQUESTS', 'this host holds too many open moves'],
  nonce: ['UNAUTHORIZED', 'this request cannot be used'],
  format: ['PRECONDITION_FAILED', 'this host takes the disk in none of the forms offered'],
} as const;

type Refusal = keyof typeof REFUSALS;

function refuse(reason: Refusal, detail: string, cause?: unknown): MoveRequestError {
  getImpdLogger('move').warning('refused to open a move over a set: {detail}', { detail });

  const [code, message] = REFUSALS[reason];

  return new MoveRequestError(code, message, cause ?? new Error(detail));
}

// the same checks that a stream's ticket makes of the name
async function requireFreeName(deps: OpenSetMoveDeps, input: MoveOpen): Promise<void> {
  try {
    deps.imps.requireFreeName(input.name, input.project);
  } catch (error) {
    throw refuse('name', getErrorMessage(error), error);
  }

  // the imp's services come later, with the set's header, which is checked with them
  const claim = { project: input.project, name: input.name, servicePorts: {} };

  const refusal = await readAddressRefusal(deps.db, claim);

  if (refusal !== null) {
    throw refuse('name', formatAddressRefusal(claim, refusal));
  }
}

// The checks of a stream's ticket for a warm move, against this host, and the limits that the
// ticket then holds the sender to. A refusal names the check that failed and nothing else.
function requireWarm(deps: OpenSetMoveDeps, input: MoveOpen, warm: MoveOpenWarm): MoveTicketWarm {
  if (!deps.isMemoryReceivable) {
    throw refuseWarm(
      `this host cannot restore ${input.name}'s memory: it runs no guest in a jail and a namespace`,
    );
  }

  const mismatches = collectWarmMismatches(warm.move, deps.readWarmHost());

  if (mismatches.length > 0) {
    throw refuseWarm(`this host cannot load ${input.name}'s memory: ${mismatches.join('; ')}`);
  }

  if (warm.memDataBytes > warm.memBytes || input.bytes < warm.vmstateBytes + warm.memDataBytes) {
    throw refuseWarm(`${input.name}'s memory is larger than the move says`);
  }

  return {
    vmstateBytes: warm.vmstateBytes,
    memBytes: warm.memBytes,
    driveSha256: warm.systemDrive.sha256,
    driveBytes: warm.systemDrive.bytes,
    isDriveNeeded: !existsSync(buildSystemDrivePath(deps.dataDir, warm.systemDrive.sha256)),
  };
}

// A refusal of a warm move says why, for the caller who moves the imp cold instead. Its data marks
// it, so the sender passes the words on.
function refuseWarm(reason: string): MoveRequestError {
  getImpdLogger('move').warning('refused to open a warm move over a set: {reason}', { reason });

  return new MoveRequestError(
    'PRECONDITION_FAILED',
    `${reason}. impz move --stop moves it cold`,
    new Error(reason),
    { refusal: 'warm' },
  );
}
