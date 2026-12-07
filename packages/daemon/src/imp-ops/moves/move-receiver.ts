import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  MoveCommitReply,
  MoveOfferReply,
  MoveOfferSchema,
  MoveTicket,
  WarmHost,
  WarmMove,
} from '@impz/api';
import { formatHostLabel, formatImpRef, parseImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type * as z from 'zod';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { EgressService } from '../../network/egress/egress-service';
import { listImps, updateImpCommitted } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { readImpsByLabel } from '../../platform/db/read-imps-by-label';
import {
  claimMoveTicketStream,
  createMoveTicketInFreeSlot,
  listMoveTickets,
  readMoveTicket,
  readStagedMoveTicket,
  removeMoveTickets,
  updateMoveTicket,
  writeMoveTicket,
} from '../../platform/db/read-move-ticket';
import type { MoveTicketRow, NewMoveTicketRow } from '../../platform/db/read-move-ticket';
import { SlotTakenError } from '../../platform/db/slot-taken-error';
import type { LiveGuard } from '../../platform/db/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { mintOpaqueToken } from '../../platform/secrets/mint-opaque-token';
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
import type { Receipt } from './build-ticket-header';
import { COMMIT_WINDOW_MS } from './commit-window-ms';
import { PART_WAIT_MS, createPartPipe } from './create-part-pipe';
import type { PartPipe } from './create-part-pipe';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER } from './move-header';
import { MoveHeaderRefusedError } from './move-header-refused-error';
import { MoveRequestError } from './move-request-error';
import { readMoveStream } from './read-move-stream';
import { collectWarmMismatches } from './read-warm-host';
import { removeStagedImp } from './remove-staged-imp';
import { requireMoveTicket } from './require-move-ticket';
import type { CheckedTicket } from './require-move-ticket';

const STREAM_WINDOW_MS = 10 * 60 * 1000;

type ReceivedPart =
  | { readonly kind: 'part'; readonly part: number }
  | { readonly kind: 'receipt'; readonly receipt: Receipt };

export interface MovePeerCalls {
  readonly ranges: Pick<PeerRanges, 'isAllowed'>;
  readonly requireTicket: (request: Request) => Promise<CheckedTicket>;
  readonly offer: (offer: z.output<typeof MoveOfferSchema>) => Promise<MoveOfferReply>;
  readonly receive: (checked: CheckedTicket, request: Request) => Promise<ReceivedPart>;
  readonly commit: (checked: CheckedTicket) => Promise<MoveCommitReply>;
  readonly abort: (checked: CheckedTicket) => Promise<MoveCommitReply>;
}

export interface MoveReceiver {
  // the project is the one the incoming imp sits in, or null for an imp with none
  readonly issueTicket: (
    name: string,
    project: string | null,
    bytes: number,

    // `guard` runs just before the ticket's row is written
    options?: Readonly<{ warm?: WarmMove | undefined; guard?: LiveGuard }>,
  ) => Promise<MoveTicket>;

  // the reference is the ID, name or project/name of the imp that waits for a commit
  readonly reissueTicket: (reference: string, guard?: LiveGuard) => Promise<MoveTicket>;
  readonly peerCalls: MovePeerCalls;
  readonly recover: () => Promise<void>;
}

export interface MoveReceiverDeps {
  readonly config: Pick<ImpOpsConfig, 'subnet' | 'guestNetns'>;
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: Pick<
    StorageBackend,
    'kind' | 'resolveImpPaths' | 'createImpDisk' | 'receiveMoveSnapshots' | 'openStage'
  >;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact' | 'commitStaged'>;
  readonly storageGate: Pick<StorageGate, 'join'>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom' | 'withRoom'>;
  readonly images: Pick<ImageService, 'resolveImage'>;
  readonly imps: Pick<Imps, 'createImp' | 'destroyImp' | 'lockImpId' | 'requireFreeName'>;
  readonly grants: Pick<ImpGrants, 'addGrant'>;
  readonly egress: Pick<EgressService, 'writeAnswers'>;
  readonly ranges: PeerRanges;
  readonly readIdentity: () => HostIdentity;
  readonly readWarmHost: () => WarmHost;
  readonly readPeerUrl: () => Promise<string>;
  readonly onCommitted: (name: string) => void;
  readonly now: () => number;
}

type StreamOutcome = { readonly receipt: Receipt } | { readonly error: Error };

interface ReceiveSession {
  readonly pipe: PartPipe;
  nextPart: number;
  lastPartAt: number;
  readonly result: Promise<StreamOutcome>;
}

export function createMoveReceiver(deps: MoveReceiverDeps): MoveReceiver {
  const tempDir = join(deps.dataDir, 'moves');

  const sessions = new Map<string, ReceiveSession>();

  const writeTicketRow = async (
    name: string,
    bytes: number,
    fields: Partial<MoveTicketRow>,
    options: Readonly<{
      write?: (row: NewMoveTicketRow, guard: LiveGuard | undefined) => Promise<void>;
      guard?: LiveGuard;
    }> = {},
  ) => {
    // the write runs the guard first in the transaction that writes the row
    const write =
      options.write ??
      ((row: NewMoveTicketRow, guard: LiveGuard | undefined) =>
        deps.db.transaction().execute(async (trx) => {
          await guard?.(trx);
          await writeMoveTicket(trx, row);
        }));

    const created = mintOpaqueToken(MOVE_TICKET_PREFIX);
    const now = deps.now();

    await write(
      {
        id: created.id,
        secret_sha256: hashSecret(created.secret).toString('hex'),
        name,
        bytes,
        imp_id: fields.imp_id ?? null,
        issued_at: now,
        stream_by: now + STREAM_WINDOW_MS,
        stream_used_at: fields.stream_used_at ?? null,
        receipt: fields.receipt ?? null,
        commit_until: fields.commit_until ?? null,
        committed_at: null,
        slot: fields.slot ?? null,
      },
      options.guard,
    );

    return {
      ticket: created.text,
      expiresAt: new Date(now + STREAM_WINDOW_MS),
      peerUrl: await deps.readPeerUrl(),
    };
  };

  const offer = async (offered: z.output<typeof MoveOfferSchema>): Promise<MoveOfferReply> => {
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
      return { receipt: await readMoveStream(deps, { tempDir, stream: pipe.stream, row, secret }) };
    } catch (error) {
      const failure = toStreamFailure(error);

      getImpdLogger('move')
        .with({ imp: row.name })
        .warning('the move stream failed: {error}', { error: failure.message });

      // A refused header wrote nothing: the claim goes back, and the slot stays held, so a
      // corrected stream can use the same ticket. The ticket is free before the client hears.
      await (error instanceof MoveHeaderRefusedError
        ? updateMoveTicket(deps.db, row.id, { stream_used_at: null })
        : updateMoveTicket(deps.db, row.id, { slot: null }));

      pipe.fail(failure);

      return { error: failure };
    }
  };

  const openSession = async (row: MoveTicketRow, secret: string): Promise<ReceiveSession> => {
    if (deps.now() > row.stream_by) {
      throw new MoveRequestError('GONE', 'the move ticket expired before its stream started');
    }

    // The ticket holds no project, so the header's check of the host label (the API host's too)
    // runs once the stream starts; a header it rejects leaves the ticket unused again.
    const isClaimed = await claimMoveTicketStream(deps.db, row.id, deps.now());

    if (!isClaimed) {
      throw new MoveRequestError('CONFLICT', 'the move ticket was used for a stream already');
    }

    const pipe = createPartPipe();
    const result = readStreamOrFail(pipe, row, secret);
    const session: ReceiveSession = { pipe, nextPart: 0, lastPartAt: deps.now(), result };

    sessions.set(row.id, session);
    void removeSessionLater(row.id, session);

    return session;
  };

  const removeSessionLater = async (id: string, session: ReceiveSession): Promise<void> => {
    await session.result;

    setTimeout(() => {
      if (sessions.get(id) === session) {
        sessions.delete(id);
      }
    }, PART_WAIT_MS).unref();
  };

  const receive = async (checked: CheckedTicket, request: Request): Promise<ReceivedPart> => {
    const row = checked.row;
    const part = Number(request.headers.get(MOVE_PART_HEADER) ?? '0');
    const existing = sessions.get(row.id);

    if (request.headers.get(MOVE_FINISH_HEADER) === '1') {
      if (existing === undefined) {
        throw new MoveRequestError('CONFLICT', 'no stream to finish for this ticket');
      }

      existing.pipe.end();

      const outcome = await existing.result;

      sessions.delete(row.id);

      return requireReceipt(outcome);
    }

    const session = part === 0 ? await openSession(row, checked.ticket.secret) : existing;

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

  const writeCommit = async (imp: ImpRecord, row: MoveTicketRow): Promise<void> => {
    const isWarm = row.slot !== null;

    if (isWarm && (await deps.sleepMemory.read(imp.id)) === null) {
      throw new MoveRequestError('CONFLICT', 'the received memory snapshot is not complete');
    }

    await updateImpCommitted(deps.db, imp.id, deps.now(), isWarm);

    deps.onCommitted(row.name);

    getImpdLogger('move').with({ imp: row.name }).info('committed; it lives here now');
  };

  const commit = (checked: CheckedTicket): Promise<MoveCommitReply> => {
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
        return { isCommitted: true };
      }

      if (row === undefined || imp === undefined || settled === 'none') {
        throw new MoveRequestError('CONFLICT', 'nothing to commit: the received copy is gone');
      }

      if (row.commit_until !== null && deps.now() > row.commit_until) {
        throw new MoveRequestError('GONE', 'the commit window ended; reissue the ticket');
      }

      // the setting may have turned on since the stream landed
      deps.imps.requireFreeName(row.name, imp.project);

      await writeCommit(imp, row);

      return { isCommitted: true };
    });
  };

  const abort = async (checked: CheckedTicket): Promise<MoveCommitReply> => {
    const impId = checked.row.imp_id;

    sessions.get(checked.row.id)?.pipe.fail(new Error('the source aborted the move'));
    const removeTickets = () => removeMoveTickets(deps.db, checked.row.id, impId);

    if (impId === null) {
      await removeTickets();

      return { isCommitted: false };
    }

    const settled = await deps.imps.lockImpId(impId, async (imp) => {
      const row = await readMoveTicket(deps.db, checked.row.id);

      const found = row === undefined ? 'none' : readSettled(row, imp);

      if (found !== 'committed') {
        await removeTickets();
      }

      return found;
    });

    if (settled === 'committed') {
      return { isCommitted: true };
    }

    await removeStagedImp(deps, impId);

    getImpdLogger('move').with({ imp: checked.row.name }).info('aborted by the source');

    return { isCommitted: false };
  };

  return {
    issueTicket: async (name, project, bytes, options = {}) => {
      const warm = options.warm;
      const guard = options.guard;

      deps.imps.requireFreeName(name, project);

      const [taken] = await readImpsByLabel(deps.db, formatHostLabel({ project, name }));

      if (taken !== undefined) {
        throw new ImpdError('CONFLICT', {
          message:
            formatImpRef(taken) === formatImpRef({ project, name })
              ? `this host has an imp named ${formatImpRef(taken)}`
              : `this host has imp ${formatImpRef(taken)}, which holds the host label of ${formatImpRef({ project, name })}`,
          data: { kind: 'imp' as const, name },
        });
      }

      await deps.diskBudget.requireRoom(2 * bytes);

      if (warm === undefined) {
        return writeTicketRow(name, bytes, {}, { ...(guard !== undefined && { guard }) });
      }

      const mismatches = collectWarmMismatches(warm, deps.readWarmHost());

      if (mismatches.length > 0) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: `this host cannot load ${name}'s memory: ${mismatches.join('; ')}`,
        });
      }

      return writeTicketRow(
        name,
        bytes,
        { slot: warm.slot },
        {
          ...(guard !== undefined && { guard }),
          write: async (row, writeGuard) => {
            const isKept = await createMoveTicketInFreeSlot(
              deps.db,
              { ...row, slot: warm.slot },
              deps.now(),
              writeGuard,
            );

            if (!isKept) {
              throw new ImpdError('CONFLICT', {
                message: `slot ${String(warm.slot)}, which ${name}'s memory needs, is taken here`,
              });
            }
          },
        },
      );
    },

    reissueTicket: async (reference, guard) => {
      const ref = parseImpRef(reference);
      const imp = ref === null ? undefined : await readImpByRef(deps.db, ref);

      const staged =
        imp?.moveState === 'receiving' ? await readStagedMoveTicket(deps.db, imp.id) : undefined;

      if (imp === undefined || staged === undefined) {
        throw new ImpdError('NOT_FOUND', {
          message: `no imp named ${reference} waits for a commit here`,
          data: { kind: 'imp' as const, name: reference },
        });
      }

      return writeTicketRow(
        imp.name,
        0,
        {
          imp_id: imp.id,
          stream_used_at: deps.now(),
          receipt: staged.receipt,
          commit_until: deps.now() + COMMIT_WINDOW_MS,
          slot: staged.slot,
        },
        { ...(guard !== undefined && { guard }) },
      );
    },

    peerCalls: {
      ranges: deps.ranges,
      requireTicket: (request) => requireMoveTicket(deps.db, request),
      offer,
      receive,
      commit,
      abort,
    },

    recover: async () => {
      const rows = await listMoveTickets(deps.db);

      for (const row of rows) {
        const isCutShort = row.stream_used_at !== null && row.receipt === null;
        const isUnused = row.stream_used_at === null && deps.now() > row.stream_by;

        const isSpent =
          row.committed_at !== null && row.commit_until !== null && deps.now() > row.commit_until;

        if (isCutShort && row.imp_id !== null) {
          await removeStagedImp(deps, row.imp_id);
        }

        if (isCutShort || isUnused || isSpent) {
          await removeMoveTickets(deps.db, row.id, null);
        }
      }

      const left = await listMoveTickets(deps.db);

      const ticketed = new Set(left.map((row) => row.imp_id));

      for (const imp of await listImps(deps.db)) {
        if (imp.moveState === 'receiving' && !ticketed.has(imp.id)) {
          await removeStagedImp(deps, imp.id);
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

  return new ImpdError('INTERNAL_SERVER_ERROR', { message: getErrorMessage(error), cause: error });
}

function requireReceipt(outcome: StreamOutcome): ReceivedPart {
  if ('error' in outcome) {
    throw outcome.error;
  }

  return { kind: 'receipt', receipt: outcome.receipt };
}

function readSettled(
  row: MoveTicketRow,
  imp: ImpRecord | undefined,
): 'committed' | 'staged' | 'none' {
  if (row.committed_at !== null || (imp !== undefined && imp.moveState === null)) {
    return 'committed';
  }

  return imp?.moveState === 'receiving' ? 'staged' : 'none';
}
