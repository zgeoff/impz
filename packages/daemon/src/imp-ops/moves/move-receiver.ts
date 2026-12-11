import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  MoveCommitReply,
  MoveOfferReply,
  MoveOfferSchema,
  MoveOpen,
  MoveOpenReply,
  WarmHost,
} from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type * as z from 'zod';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { EgressService } from '../../network/egress/egress-service';
import { listImps, readImpById, updateImpCommitted } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import {
  claimMoveTicketStream,
  listMoveTickets,
  readMoveTicket,
  removeMoveTicketChain,
  removeMoveTickets,
  updateMoveTicket,
} from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { SlotTakenError } from '../../platform/db/slot-taken-error';
import { writePeerNonce } from '../../platform/db/write-peer-nonce';
import type { PeerNonceOutcome } from '../../platform/db/write-peer-nonce';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import type { SleepMemory } from '../../vm/sleep/types';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import type { ImpGrants } from '../imp-grants';
import { readImageInUse } from '../imp-import/read-image-in-use';
import type { ImpOpsConfig } from '../imp-ops-config';
import { buildOfferedDigests } from './build-offered-digests';
import type { PeerRanges } from './build-peer-ranges';
import { MOVE_TICKET_PREFIX } from './build-ticket-header';
import { PART_WAIT_MS, createPartPipe } from './create-part-pipe';
import type { PartPipe } from './create-part-pipe';
import { createTicketIssuer } from './create-ticket-issuer';
import type { TicketIssuer } from './create-ticket-issuer';
import { MoveHeaderRefusedError } from './move-header-refused-error';
import { MoveRequestError } from './move-request-error';
import { openSetMove } from './open-set-move';
import type { PeerSigner } from './peer-signer';
import { readMoveStream } from './read-move-stream';
import { readSettled } from './read-settled';
import { removeStagedImp } from './remove-staged-imp';
import { requireMoveTicket } from './require-move-ticket';
import type { CheckedTicket } from './require-move-ticket';
import { requireReceipt } from './require-receipt';
import { requireSigningKey } from './require-signing-key';
import type { PartRequest, PeerCaller, PeerStep, ReceivedPart, StreamOutcome } from './types';

export interface MovePeerCalls {
  readonly ranges: Pick<PeerRanges, 'isAllowed'>;
  readonly requireTicket: (request: Request) => Promise<CheckedTicket>;

  // this host's own URL for peers, which a signed request names
  readonly readPeerUrl: () => Promise<string>;

  // writes the nonce of a request whose age is checked by the clock of the same transaction
  readonly claimNonce: (
    issuer: string,
    nonce: string,
    createdAtMs: number,
  ) => Promise<PeerNonceOutcome>;

  // when the ticket's step ends, and whether the step still runs after that
  readonly readDeadline: (
    checked: CheckedTicket,
    step: PeerStep,
  ) => Promise<{
    readonly expiresAt: number;
    readonly survivesExpiry: boolean;
  }>;
  readonly offer: (
    caller: PeerCaller,
    offer: z.output<typeof MoveOfferSchema>,
  ) => Promise<MoveOfferReply>;
  readonly receive: (
    caller: PeerCaller,
    checked: CheckedTicket,
    request: PartRequest,
  ) => Promise<ReceivedPart>;
  readonly commit: (caller: PeerCaller, checked: CheckedTicket) => Promise<MoveCommitReply>;

  // mints a set ticket for the caller, with the request's nonce, in one transaction
  readonly open: (
    caller: PeerCaller,
    claim: Readonly<{ nonce: string; createdAtMs: number }>,
    input: MoveOpen,
  ) => Promise<MoveOpenReply>;
  readonly abort: (caller: PeerCaller, checked: CheckedTicket) => Promise<MoveCommitReply>;
}

export interface MoveReceiver extends TicketIssuer {
  readonly peerCalls: MovePeerCalls;

  // fails each open stream of the issuer, for a host that is no longer trusted
  readonly failIssuerSessions: (issuer: string) => void;
  readonly recover: () => Promise<void>;
}

export interface MoveReceiverDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet' | 'guestNetns' | 'jailerBin' | 'moves'>;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: Pick<
    StorageBackend,
    'kind' | 'resolveImpPaths' | 'createImpDisk' | 'receiveMoveSnapshots' | 'openStage' | 'streams'
  >;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact' | 'commitStaged'>;
  readonly storageGate: Pick<StorageGate, 'join'>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom' | 'checkRoom' | 'withRoom'>;
  readonly images: Pick<ImageService, 'resolveImage'>;
  readonly imps: Pick<Imps, 'createImp' | 'destroyStagedImp' | 'lockImpId' | 'requireFreeName'>;
  readonly grants: Pick<ImpGrants, 'addGrant'>;
  readonly egress: Pick<EgressService, 'writeAnswers'>;
  readonly ranges: PeerRanges;
  readonly readIdentity: () => HostIdentity;
  readonly signer: PeerSigner;
  readonly readWarmHost: () => WarmHost;
  readonly readPeerUrl: () => Promise<string>;
  readonly onCommitted: (name: string) => void;

  // told of each set ticket the moment it is minted, so its operation starts without a wait
  readonly onSetOpened?: (ticketId: string) => void;
  readonly now: () => number;
}

interface ReceiveSession {
  readonly pipe: PartPipe;
  readonly issuer: string;
  nextPart: number;
  lastPartAt: number;
  result: Promise<StreamOutcome>;
}

export function createMoveReceiver(deps: MoveReceiverDeps): MoveReceiver {
  const tempDir = join(deps.dataDir, 'moves');

  const sessions = new Map<string, ReceiveSession>();

  const tickets = createTicketIssuer(deps);

  // A failure is logged, and the sweep finds the imp with no ticket and removes it again.
  const removeStaged = (staged: Parameters<typeof removeStagedImp>[1]) =>
    Promise.allSettled([removeStagedImp(deps, staged)]);

  const offer = async (
    caller: PeerCaller,
    offered: z.output<typeof MoveOfferSchema>,
  ): Promise<MoveOfferReply> => {
    await requireSigningKey(deps.signer, deps.db, caller);

    const digests = buildOfferedDigests(offered.imageDigest, offered.receivedImageDigest);

    const existing = await readImageInUse(deps.db, digests, deps.now());

    const needsSystemDrive =
      offered.systemDrive !== undefined &&
      !existsSync(buildSystemDrivePath(deps.dataDir, offered.systemDrive));

    return {
      needsImage: existing === undefined,
      needsSystemDrive,
      storage: deps.storage.kind,
      keepsMaxMemory: true,
      keepsLeases: true,
      keepsPublicEgress: true,
      keepsBackupOff: true,
    };
  };

  const readStreamOrFail = async (
    pipe: PartPipe,
    row: MoveTicketRow,
    secret: string,
  ): Promise<StreamOutcome> => {
    try {
      return {
        receipt: await readMoveStream(deps, {
          tempDir,
          stream: pipe.stream,
          row,
          secret,
        }),
      };
    } catch (error) {
      const failure = toStreamFailure(error);

      getImpdLogger('move')
        .with({ imp: row.name })
        .warning('the move stream failed: {error}', { error: failure.message });

      // A refused header wrote nothing: the claim goes back, and the slot stays held, so a
      // corrected stream can use the same ticket. The ticket is free before the client hears.
      const freed =
        error instanceof MoveHeaderRefusedError ? { stream_used_at: null } : { slot: null };

      try {
        await updateMoveTicket(deps.db, row.id, freed);
      } catch (freeError) {
        getImpdLogger('move')
          .with({ imp: row.name })
          .warning('the move ticket stayed claimed: {error}', {
            error: getErrorMessage(freeError),
          });
      }

      pipe.fail(failure);

      return { error: failure };
    }
  };

  const openSession = async (
    caller: PeerCaller,
    row: MoveTicketRow,
    secret: string,
  ): Promise<ReceiveSession> => {
    if (deps.now() > row.stream_by) {
      throw new MoveRequestError('GONE', 'the move ticket expired before its stream started');
    }

    if (sessions.has(row.id)) {
      throw new MoveRequestError('CONFLICT', 'the move ticket was used for a stream already');
    }

    // The session is registered before the claim commits, so an untrust that lands after the
    // claim finds the session and ends it. The claim itself checks the signing key in its own
    // transaction, so an untrust that landed before it writes no claim.
    const pipe = createPartPipe();
    const settled = Promise.withResolvers<StreamOutcome>();

    const session: ReceiveSession = {
      pipe,
      issuer: caller.issuer,
      nextPart: 0,
      lastPartAt: deps.now(),
      result: settled.promise,
    };

    sessions.set(row.id, session);

    try {
      const isClaimed = await claimMoveTicketStream(deps.db, row.id, deps.now(), (queries) =>
        requireSigningKey(deps.signer, queries, caller),
      );

      if (!isClaimed) {
        throw new MoveRequestError('CONFLICT', 'the move ticket was used for a stream already');
      }
    } catch (error) {
      sessions.delete(row.id);
      throw error;
    }

    const settle = async () => {
      const outcome = await readStreamOrFail(pipe, row, secret);

      settled.resolve(outcome);
    };

    void settle();
    void removeSessionLater(sessions, row.id, session);

    return session;
  };

  const receive = async (
    caller: PeerCaller,
    checked: CheckedTicket,
    request: PartRequest,
  ): Promise<ReceivedPart> => {
    const row = checked.row;
    const part = request.part;
    const existing = sessions.get(row.id);

    // a part and the finish each check the key before they touch the pipe
    await requireSigningKey(deps.signer, deps.db, caller);

    if (!request.isBodyValid) {
      const failure = new MoveRequestError(
        'BAD_REQUEST',
        `part ${String(part)} does not match its Content-Digest`,
      );

      // no byte of it reached the reader, and the stream it belongs to ends here; a finish whose
      // digest fails ends it too, before any receipt is written
      if (existing !== undefined) {
        existing.pipe.fail(failure);

        await existing.result;
      }

      throw failure;
    }

    if (request.isFinish) {
      if (existing === undefined) {
        throw new MoveRequestError('CONFLICT', 'no stream to finish for this ticket');
      }

      existing.pipe.end();

      const outcome = await existing.result;

      sessions.delete(row.id);

      return requireReceipt(outcome);
    }

    const session = part === 0 ? await openSession(caller, row, checked.ticket.secret) : existing;

    if (session?.nextPart !== part || request.body === null) {
      throw new MoveRequestError('CONFLICT', `part ${String(part)} is out of order`);
    }

    if (part > 0 && deps.now() - session.lastPartAt > PART_WAIT_MS) {
      session.pipe.fail(
        new MoveRequestError('GONE', 'the next part of the move stream came too late'),
      );

      const outcome = await session.result;

      return requireReceipt(outcome);
    }

    session.nextPart += 1;
    session.lastPartAt = deps.now();

    try {
      await session.pipe.push(request.body);

      session.lastPartAt = deps.now();
    } catch {
      const outcome = await session.result;

      return requireReceipt(outcome);
    }

    return { kind: 'part', part };
  };

  const writeCommit = async (
    caller: PeerCaller,
    imp: ImpRecord,
    row: MoveTicketRow,
  ): Promise<void> => {
    const isWarm = row.slot !== null;

    if (isWarm && (await deps.sleepMemory.read(imp.id)) === null) {
      throw new MoveRequestError('CONFLICT', 'the received memory snapshot is not complete');
    }

    // A warm commit waited on snapshot work after it took the lock, so the key is checked in the
    // write's own transaction.
    await updateImpCommitted(deps.db, imp.id, deps.now(), {
      isWarm,
      check: (queries) => requireSigningKey(deps.signer, queries, caller),
    });

    deps.onCommitted(row.name);

    getImpdLogger('move').with({ imp: row.name }).info('committed; it lives here now');
  };

  const commit = (caller: PeerCaller, checked: CheckedTicket): Promise<MoveCommitReply> => {
    const impId = checked.row.imp_id;

    if (checked.row.receipt === null || impId === null) {
      return Promise.reject(
        new MoveRequestError('CONFLICT', 'nothing to commit: no receipt for this ticket'),
      );
    }

    return deps.imps.lockImpId(impId, async (imp) => {
      const row = await readMoveTicket(deps.db, checked.row.id);

      const settled = row === undefined ? 'none' : readSettled(row, imp);

      if (settled === 'committed') {
        return { isCommitted: true, impId };
      }

      if (row === undefined || imp === undefined || settled === 'none') {
        throw new MoveRequestError('CONFLICT', 'nothing to commit: the received copy is gone');
      }

      if (row.commit_until !== null && deps.now() > row.commit_until) {
        throw new MoveRequestError('GONE', 'the commit window ended; reissue the ticket');
      }

      // the setting may have turned on since the stream landed
      deps.imps.requireFreeName(row.name, imp.project);

      await writeCommit(caller, imp, row);

      return { isCommitted: true, impId };
    });
  };

  const abort = async (caller: PeerCaller, checked: CheckedTicket): Promise<MoveCommitReply> => {
    const impId = checked.row.imp_id;

    await requireSigningKey(deps.signer, deps.db, caller);

    sessions.get(checked.row.id)?.pipe.fail(new Error('the source aborted the move'));

    // The ticket removes its own row and the tickets it was reissued from. A staged copy that
    // records no ticket, from before tickets were recorded on it, takes every ticket that names it.
    const removeTickets = async (imp: ImpRecord | undefined) => {
      // the lock may have been long to take, so the key is checked again before the removal
      await requireSigningKey(deps.signer, deps.db, caller);

      const isUnrecorded = imp?.moveState === 'receiving' && imp.moveTicketId === null;

      await (isUnrecorded
        ? removeMoveTickets(deps.db, checked.row.id, imp.id)
        : removeMoveTicketChain(deps.db, checked.row.id));
    };

    if (impId === null) {
      await removeTickets(undefined);

      return { isCommitted: false };
    }

    const settled = await deps.imps.lockImpId(impId, async (imp) => {
      const row = await readMoveTicket(deps.db, checked.row.id);

      const found = row === undefined ? 'none' : readSettled(row, imp);

      if (found !== 'committed') {
        await removeTickets(imp);
      }

      return found;
    });

    if (settled === 'committed') {
      return { isCommitted: true, impId };
    }

    await removeStaged({ id: impId, name: checked.row.name, ticketId: checked.row.id });

    getImpdLogger('move').with({ imp: checked.row.name }).info('aborted by the source');

    return { isCommitted: false };
  };

  const readDeadline: MovePeerCalls['readDeadline'] = async (checked, step) => {
    const row = checked.row;

    if (step === 'abort') {
      return { expiresAt: row.stream_by, survivesExpiry: true };
    }

    if (step === 'offer' || step === 'first-part') {
      return { expiresAt: row.stream_by, survivesExpiry: false };
    }

    if (step === 'commit') {
      const imp = row.imp_id === null ? undefined : await readImpById(deps.db, row.imp_id);
      const isSettled = readSettled(row, imp) === 'committed';

      return {
        expiresAt: row.commit_until ?? row.stream_by,
        survivesExpiry: isSettled,
      };
    }

    // a part after the first and the finish belong to a stream that has begun
    return { expiresAt: Number.POSITIVE_INFINITY, survivesExpiry: false };
  };

  return {
    issueTicket: tickets.issueTicket,
    reissueTicket: tickets.reissueTicket,

    failIssuerSessions: (issuerName) => {
      for (const session of sessions.values()) {
        if (session.issuer === issuerName) {
          session.pipe.fail(
            new MoveRequestError('UNAUTHORIZED', 'the sending host is not trusted any more'),
          );
        }
      }
    },

    peerCalls: {
      ranges: deps.ranges,
      requireTicket: (request) => requireMoveTicket(deps.db, request),
      readPeerUrl: deps.readPeerUrl,
      claimNonce: (issuer, nonce, createdAtMs) =>
        writePeerNonce(deps.db, { issuer, nonce, createdAtMs }, deps.now),
      readDeadline,
      offer,
      receive,
      commit,
      abort,
      open: async (caller, claim, input) => {
        const reply = await openSetMove(
          {
            db: deps.db,
            imps: deps.imps,
            diskBudget: deps.diskBudget,
            signer: deps.signer,
            isEnabled: deps.config.moves.sets,
            dataDir: deps.dataDir,
            readWarmHost: deps.readWarmHost,
            isMemoryReceivable: deps.config.guestNetns !== null && deps.config.jailerBin !== null,
            isStreamReceivable: deps.storage.streams !== undefined,
            now: deps.now,
          },
          { caller, claim, input },
        );

        const minted = parseOpaqueToken(MOVE_TICKET_PREFIX, reply.ticket);

        if (minted !== null) {
          deps.onSetOpened?.(minted.id);
        }

        return reply;
      },
    },

    recover: async () => {
      const rows = await listMoveTickets(deps.db);

      for (const row of rows) {
        // the move-receive operation owns a set ticket and the imp it names
        if (row.kind === 'set') {
          continue;
        }

        const isCutShort =
          row.kind === 'stream' && row.stream_used_at !== null && row.receipt === null;

        const isUnused = row.stream_used_at === null && deps.now() > row.stream_by;

        const isSpent =
          row.committed_at !== null && row.commit_until !== null && deps.now() > row.commit_until;

        if (isCutShort && row.imp_id !== null) {
          await removeStaged({ id: row.imp_id, name: row.name, ticketId: row.id });
        }

        if (isCutShort || isUnused || isSpent) {
          await removeMoveTickets(deps.db, row.id, null);
        }
      }

      const left = await listMoveTickets(deps.db);

      // a staged imp is ticketed while the ticket that created it is left; one with no ticket
      // recorded is ticketed while any ticket names it
      const ticketIds = new Set(left.map((row) => row.id));
      const namedImpIds = new Set(left.map((row) => row.imp_id));

      for (const imp of await listImps(deps.db)) {
        const isTicketed =
          imp.moveTicketId === null ? namedImpIds.has(imp.id) : ticketIds.has(imp.moveTicketId);

        if (imp.moveState === 'receiving' && !isTicketed) {
          await removeStaged({ id: imp.id, name: imp.name, ticketId: imp.moveTicketId });
        }
      }

      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function toStreamFailure(error: unknown): Error {
  if (error instanceof SlotTakenError) {
    return new MoveRequestError('CONFLICT', error.message);
  }

  if (error instanceof ImpdError) {
    return error;
  }

  return new ImpdError('INTERNAL_SERVER_ERROR', {
    message: getErrorMessage(error),
    cause: error,
  });
}

// Outside the receiver, so its timer holds only the sessions: a closure inside would hold the
// receiver's whole scope, with its database and its host, for the minute after a stopped impd.
async function removeSessionLater(
  sessions: Map<string, ReceiveSession>,
  id: string,
  session: ReceiveSession,
): Promise<void> {
  await session.result;

  setTimeout(() => {
    if (sessions.get(id) === session) {
      sessions.delete(id);
    }
  }, PART_WAIT_MS).unref();
}
