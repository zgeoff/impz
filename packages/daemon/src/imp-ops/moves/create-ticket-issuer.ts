import type { MoveTicket, WarmHost, WarmMove } from '@impz/api';
import { formatHostLabel, formatImpRef, parseImpRef } from '@impz/api';
import type { Imps } from '../../imps/imps/imp-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { readImpsByLabel } from '../../platform/db/read-imps-by-label';
import {
  createMoveTicketInFreeSlot,
  readMoveTicket,
  readStagedMoveTicket,
  writeMoveTicket,
} from '../../platform/db/read-move-ticket';
import type { MoveTicketRow, NewMoveTicketRow } from '../../platform/db/read-move-ticket';
import type { LiveGuard } from '../../platform/db/types';
import { updateImpMoveTicket } from '../../platform/db/update-imp-move-ticket';
import { ImpdError } from '../../platform/errors/impd-error';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { mintOpaqueToken } from '../../platform/secrets/mint-opaque-token';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import { MOVE_TICKET_PREFIX } from './build-ticket-header';
import { COMMIT_WINDOW_MS } from './commit-window-ms';
import type { PeerSigner } from './peer-signer';
import { collectWarmMismatches } from './read-warm-host';

const STREAM_WINDOW_MS = 10 * 60 * 1000;

export interface TicketIssuerDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'lockImpId' | 'requireFreeName'>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
  readonly signer: PeerSigner;
  readonly readWarmHost: () => WarmHost;
  readonly readPeerUrl: () => Promise<string>;
  readonly now: () => number;
}

export interface TicketIssuer {
  // the project is the one the incoming imp sits in, or null for an imp with none
  // `from` is the issuer of the host that sends; the ticket is for that host alone
  readonly issueTicket: (
    name: string,
    project: string | null,
    bytes: number,

    // `guard` runs just before the ticket's row is written
    options: Readonly<{
      from: string | undefined;
      warm?: WarmMove | undefined;
      guard?: LiveGuard;
    }>,
  ) => Promise<MoveTicket>;

  // the reference is the ID, name or project/name of the imp that waits for a commit
  readonly reissueTicket: (
    reference: string,
    from: string | undefined,
    guard?: LiveGuard,
  ) => Promise<MoveTicket>;
}

export function createTicketIssuer(deps: TicketIssuerDeps): TicketIssuer {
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
        peer_issuer: fields.peer_issuer ?? null,
        project: fields.project ?? null,
        reissued_from: fields.reissued_from ?? null,
      },
      options.guard,
    );

    const peerUrl = await deps.readPeerUrl();

    return {
      ticket: created.text,
      expiresAt: new Date(now + STREAM_WINDOW_MS),
      peerUrl,
      issuer: deps.signer.issuer,
    };
  };

  const requireTrustedSender = async (from: string | undefined): Promise<string> => {
    if (from === undefined) {
      throw new ImpdError('BAD_REQUEST', {
        message: "this call needs the sending host's issuer as from: upgrade the impz CLI",
      });
    }

    const record = await deps.signer.readIssuer(from);

    if (record === null) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `${from} is not a trusted host here: run impz host trust with its key on this host`,
      });
    }

    return from;
  };

  const issueWarmTicket = (
    name: string,
    bytes: number,
    warm: WarmMove,
    options: Readonly<{
      fields: Pick<MoveTicketRow, 'peer_issuer' | 'project'>;
      guard?: LiveGuard;
    }>,
  ) => {
    const guard = options.guard;
    const mismatches = collectWarmMismatches(warm, deps.readWarmHost());

    if (mismatches.length > 0) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `this host cannot load ${name}'s memory: ${mismatches.join('; ')}`,
      });
    }

    return writeTicketRow(
      name,
      bytes,
      { slot: warm.slot, ...options.fields },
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
  };

  const issueTicket: TicketIssuer['issueTicket'] = async (name, project, bytes, options) => {
    const warm = options.warm;
    const guard = options.guard;

    const from = await requireTrustedSender(options.from);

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
      return writeTicketRow(
        name,
        bytes,
        { peer_issuer: from, project },
        { ...(guard !== undefined && { guard }) },
      );
    }

    return issueWarmTicket(name, bytes, warm, {
      fields: { peer_issuer: from, project },
      ...(guard !== undefined && { guard }),
    });
  };

  // The ticket whose receipt a reissue carries on: the one that the staged imp's row records, so a
  // receipt that an earlier move of the same imp ID left never takes the copy. An imp that records
  // no ticket, from before tickets were recorded on it, takes the ticket that names it.
  const readOwnTicket = async (imp: ImpRecord): Promise<MoveTicketRow | undefined> => {
    if (imp.moveTicketId === null) {
      return readStagedMoveTicket(deps.db, imp.id);
    }

    const owner = await readMoveTicket(deps.db, imp.moveTicketId);

    return owner?.receipt === null ? undefined : owner;
  };

  const reissueTicket: TicketIssuer['reissueTicket'] = async (reference, from, guard) => {
    const sender = await requireTrustedSender(from);

    const ref = parseImpRef(reference);
    const found = ref === null ? undefined : await readImpByRef(deps.db, ref);

    const notFound = () =>
      new ImpdError('NOT_FOUND', {
        message: `no imp named ${reference} waits for a commit here`,
        data: { kind: 'imp' as const, name: reference },
      });

    if (found === undefined) {
      throw notFound();
    }

    // The ticket is read and written under the imp's lock, so an abort or a commit cannot land
    // between the read and the write.
    return deps.imps.lockImpId(found.id, async (imp) => {
      const staged = imp?.moveState === 'receiving' ? await readOwnTicket(imp) : undefined;

      if (imp === undefined || staged === undefined) {
        throw notFound();
      }

      if (staged.peer_issuer !== null && staged.peer_issuer !== sender) {
        throw new ImpdError('FORBIDDEN', {
          message: `the ticket of ${reference} was made for ${staged.peer_issuer}, not ${sender}`,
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
          peer_issuer: sender,
          project: staged.project,
          reissued_from: staged.id,
        },
        {
          ...(guard !== undefined && { guard }),

          // the staged copy goes to the new ticket with its row, so its abort removes the copy
          write: (row, rowGuard) =>
            deps.db.transaction().execute(async (trx) => {
              await rowGuard?.(trx);
              await writeMoveTicket(trx, row);
              await updateImpMoveTicket(trx, imp.id, row.id);
            }),
        },
      );
    });
  };

  return { issueTicket, reissueTicket };
}
