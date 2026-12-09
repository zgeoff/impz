import { formatHostLabel, formatImpRef } from '@impz/api';
import type { MoveOpen, MoveOpenReply } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpsByLabel } from '../../platform/db/read-imps-by-label';
import { countLiveSetTickets, writeMoveTicket } from '../../platform/db/read-move-ticket';
import { writePeerNonceIn } from '../../platform/db/write-peer-nonce';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { mintOpaqueToken } from '../../platform/secrets/mint-opaque-token';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackendKind } from '../../vm/vm-config';
import { MOVE_TICKET_PREFIX } from './build-ticket-header';
import { MoveRequestError } from './move-request-error';
import type { PeerSigner } from './peer-signer';
import { requireSigningKey } from './require-signing-key';
import type { PeerCaller } from './types';

// how long a set ticket waits for the receiver's first read of its set
const SET_FIRST_READ_MS = 30 * 60 * 1000;

// the set tickets that one sender, and all senders together, may hold at once
const SET_TICKETS_PER_ISSUER = 8;
const SET_TICKETS_PER_HOST = 32;

export interface OpenSetMoveDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'requireFreeName'>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
  readonly storageKind: StorageBackendKind;
  readonly signer: Pick<PeerSigner, 'readIssuer'>;
  readonly isEnabled: boolean;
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

  try {
    await deps.diskBudget.requireRoom(pickRoomBytes(deps.storageKind, call.input.bytes));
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

    await writeMoveTicket(trx, {
      id: created.id,
      secret_sha256: hashSecret(created.secret).toString('hex'),
      kind: 'set',
      set_secret: created.secret,
      name: call.input.name,
      bytes: call.input.bytes,
      disk_bytes: call.input.diskBytes,
      imp_id: null,
      issued_at: at,
      stream_by: at + SET_FIRST_READ_MS,
      stream_used_at: null,
      receipt: null,
      commit_until: null,
      committed_at: null,
      slot: null,
      peer_issuer: call.caller.issuer,
      project: call.input.project,
    });

    return { kind: 'minted' as const, firstReadByMs: at + SET_FIRST_READ_MS };
  });

  if (outcome.kind === 'nonce') {
    throw refuse('nonce', `the request's nonce was refused: ${outcome.nonce}`);
  }

  if (outcome.kind === 'many') {
    throw refuse(
      'many',
      `${call.caller.issuer} holds ${String(outcome.mine)} open set tickets, ${String(outcome.all)} in all`,
    );
  }

  getImpdLogger('move').info('opened a move over a set for {name} from {issuer}', {
    name: call.input.name,
    issuer: call.caller.issuer,
  });

  return { ticket: created.text, firstReadByMs: outcome.firstReadByMs };
}

const REFUSALS = {
  off: ['PRECONDITION_FAILED', 'this host does not take moves over sets'],
  name: ['CONFLICT', 'the name of this move is in use on this host'],
  room: ['DISK_FULL', 'this host has no room for this move'],
  many: ['TOO_MANY_REQUESTS', 'this host holds too many open moves'],
  nonce: ['UNAUTHORIZED', 'this request cannot be used'],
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

  const [taken] = await readImpsByLabel(
    deps.db,
    formatHostLabel({ project: input.project, name: input.name }),
  );

  if (taken !== undefined) {
    throw refuse(
      'name',
      `${formatImpRef(taken)} holds the host label of ${formatImpRef({ project: input.project, name: input.name })}`,
    );
  }
}

// The room a stream move holds, by the bytes of data it transfers: a copy beside the received file
// on xfs, and the received data alone on zfs, where the imp's disk is a clone of it.
function pickRoomBytes(kind: StorageBackendKind, bytes: number): number {
  return kind === 'zfs' ? bytes : 2 * bytes;
}
