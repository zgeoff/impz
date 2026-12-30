import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { match } from 'ts-pattern';
import * as z from 'zod';
import { buildMoveStartClaimKey } from '../build-move-start-claim-key';
import type { NoTables } from './no-tables';

const ImpRows = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    project: z.string().nullable(),
    state: z.string(),
    vm_id: z.string().nullable(),
    kind: z.string(),
    move_state: z.enum(['sending', 'moved', 'receiving']).nullable(),
    move_ticket_id: z.string().nullable(),
    claim_feature: z.string().nullable(),
  }),
);

const SendRows = z.array(
  z.object({
    id: z.string(),
    imp_id: z.string(),
    peer_issuer: z.string(),
    secret_sha256: z.string(),
    phase: z.enum(['open', 'fetched', 'accepted', 'committed']),
    outcome: z.enum(['moved', 'aborted']).nullable(),
    source_mark: z.enum(['sending', 'moved', 'receiving']).nullable(),
  }),
);

const ReceiveRows = z.array(
  z.object({
    id: z.string(),
    imp_id: z.string().nullable(),
    committed_at: z.number().nullable(),
  }),
);

export const MIGRATION_090_CONVERT_MOVE_AND_BUILDER_CLAIMS: Migration = {
  async up(db: Kysely<NoTables>) {
    const impRows = await sql`
      SELECT id, name, project, state, vm_id, kind, move_state, move_ticket_id, claim_feature
      FROM imps WHERE move_state IS NOT NULL OR kind = 'builder' ORDER BY id
    `.execute(db);

    const imps = ImpRows.parse(impRows.rows);

    const sendRows = await sql`
      SELECT t.id, t.imp_id, t.peer_issuer, t.secret_sha256, t.phase, o.outcome,
        i.move_state AS source_mark
      FROM move_send_tickets t LEFT JOIN move_send_outcomes o ON o.ticket_id = t.id
      LEFT JOIN imps i ON i.id = t.imp_id
      WHERE t.done_at IS NULL AND o.outcome IS NOT 'aborted'
    `.execute(db);

    const sends = SendRows.parse(sendRows.rows);

    for (const ticket of sends) {
      if (ticket.outcome === null && ticket.source_mark !== 'sending') {
        throw new Error(
          `Cannot convert send ticket ${ticket.id}: imp ${ticket.imp_id} has no sending mark.`,
        );
      }
    }

    if (imps.length === 0) {
      return;
    }

    const receiveRows = await sql`
      SELECT id, imp_id, committed_at FROM move_tickets WHERE kind = 'set'
    `.execute(db);

    const receives = ReceiveRows.parse(receiveRows.rows);

    const work = await readMoveWork(db);

    const sendsByImp = Map.groupBy(sends, (ticket) => ticket.imp_id);

    const sendsByID = new Map(sends.map((ticket) => [ticket.id, ticket]));

    const startsByImp = Map.groupBy(work.starts, (start) => start.target_id);

    for (const start of work.starts) {
      if (start.imp_id === null || start.target_id !== start.imp_id) {
        throw new Error(
          `Cannot convert move start ${start.id}: its imp ${start.imp_id} disagrees with target ${start.target_id}.`,
        );
      }

      const ticket = start.ticket_id === null ? undefined : sendsByID.get(start.ticket_id);

      if (ticket !== undefined) {
        requireSameMove(start, ticket);
      }
    }

    const claims = imps.map((imp) => ({
      id: imp.id,
      claim: pickClaim(
        imp,
        sendsByImp.get(imp.id) ?? [],
        receives.filter((each) => each.id === imp.move_ticket_id || each.imp_id === imp.id),
        startsByImp.get(imp.id) ?? [],
      ),
    }));

    const owners = new Set<string>();

    for (const entry of claims) {
      const claim = entry.claim;
      const owner = `${claim.feature}/${claim.key}`;

      if (claim.key.startsWith('uncertain/') && work.removing.has(entry.id)) {
        throw new Error(
          `Cannot convert the claim of imp ${entry.id}: an unresolved source has an open removal.`,
        );
      }

      if (owners.has(owner)) {
        throw new Error(`Cannot convert the claim of imp ${entry.id}: duplicate claim ${owner}.`);
      }

      owners.add(owner);

      const result = await sql`
        UPDATE imps SET claim_feature = ${claim.feature}, claim_key = ${claim.key},
          claim_owner_may = ${claim.ownerMay}, claim_hidden = ${claim.hidden},
          claim_refusal = ${JSON.stringify(claim.refusal)}
        WHERE id = ${entry.id} AND claim_feature IS NULL RETURNING id
      `.execute(db);

      if (result.rows.length !== 1) {
        throw new Error(`Cannot convert the claim of imp ${entry.id}.`);
      }
    }

    const expected = claims.map((entry) => ({
      id: entry.id,
      claim_feature: entry.claim.feature,
      claim_key: entry.claim.key,
      claim_owner_may: entry.claim.ownerMay,
      claim_hidden: entry.claim.hidden,
      claim_refusal: JSON.stringify(entry.claim.refusal),
    }));

    const actual = await sql`
      SELECT id, claim_feature, claim_key, claim_owner_may, claim_hidden, claim_refusal
      FROM imps WHERE move_state IS NOT NULL OR kind = 'builder' ORDER BY id
    `.execute(db);

    if (JSON.stringify(actual.rows) !== JSON.stringify(expected)) {
      throw new Error('Converted move and builder claims differ from their legacy rows.');
    }
  },
};

const StartRows = z.array(
  z.object({
    id: z.string(),
    target_id: z.string().nullable(),
    imp_id: z.string().nullable(),
    peer_issuer: z.string().nullable(),
    ticket_id: z.string().nullable(),
    secret_sha256: z.string().nullable(),
    is_recording: z.literal([0, 1]),
  }),
);

const MalformedRows = z.array(z.object({ id: z.string(), target_id: z.string().nullable() }));
const RemovalRows = z.array(z.object({ target_id: z.string() }));

async function readMoveWork(db: Kysely<NoTables>) {
  const journal = await sql`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('operations', 'operation_steps')
  `.execute(db);

  if (journal.rows.length === 0) {
    return { starts: [], removing: new Set<string>() };
  }

  const malformed = await sql`
    SELECT o.id, o.target_id
    FROM operations o JOIN operation_steps s ON s.operation_id = o.id AND s.name = 'mark'
    WHERE o.kind = 'move-start' AND o.state = 'running'
      AND (json_valid(o.params) = 0 OR json_valid(o.result) = 0 OR json_valid(s.undo_record) = 0)
  `.execute(db);

  const [unreadable] = MalformedRows.parse(malformed.rows);

  if (unreadable !== undefined) {
    throw new Error(
      `Cannot convert move start ${unreadable.id} of imp ${unreadable.target_id}: its stored work is not valid JSON.`,
    );
  }

  const startRows = await sql`
    SELECT o.id, o.target_id, json_extract(o.params, '$.impId') AS imp_id,
      json_extract(o.params, '$.issuer') AS peer_issuer,
      json_extract(o.result, '$.ticketId') AS ticket_id,
      json_extract(o.result, '$.secretSha256') AS secret_sha256,
      EXISTS (
        SELECT 1 FROM operation_steps record
        WHERE record.operation_id = o.id AND record.name = 'record'
          AND record.state IN ('running', 'succeeded', 'failed') AND record.undone_at IS NULL
      ) AS is_recording
    FROM operations o JOIN operation_steps s ON s.operation_id = o.id AND s.name = 'mark'
    WHERE o.kind = 'move-start' AND o.state = 'running'
      AND s.state IN ('running', 'succeeded', 'failed')
      AND s.undone_at IS NULL
      AND (s.undo_record IS NOT NULL OR s.state = 'succeeded')
      AND json_extract(s.undo_record, '$.isBeforeMark') IS NOT 1
  `.execute(db);

  const removalRows = await sql`
    SELECT target_id FROM operations
    WHERE kind = 'imp.remove' AND state IN ('queued', 'running') AND target_id IS NOT NULL
  `.execute(db);

  const starts = StartRows.parse(startRows.rows);
  const removals = RemovalRows.parse(removalRows.rows);

  const removing = new Set(removals.map((row) => row.target_id));
  const holders = new Set<string>();

  for (const start of starts) {
    if (start.ticket_id !== null) {
      if (holders.has(start.ticket_id)) {
        throw new Error(
          `Cannot convert the claim of imp ${start.imp_id ?? start.target_id}: more than one open start names ticket ${start.ticket_id}.`,
        );
      }

      holders.add(start.ticket_id);
    }
  }

  return { starts, removing };
}

function requireSameMove(
  start: z.infer<typeof StartRows>[number],
  ticket: z.infer<typeof SendRows>[number],
) {
  if (
    start.is_recording !== 1 ||
    start.ticket_id !== ticket.id ||
    start.imp_id !== ticket.imp_id ||
    start.peer_issuer !== ticket.peer_issuer ||
    start.secret_sha256 !== ticket.secret_sha256
  ) {
    throw new Error(
      `Cannot convert the claim of imp ${start.imp_id}: ticket ${ticket.id} disagrees with move start ${start.id}.`,
    );
  }
}

interface StoredClaim {
  readonly feature: 'images' | 'moves';
  readonly key: string;
  readonly ownerMay: 'keep' | 'remove' | 'run';
  readonly hidden: 0 | 1;
  readonly refusal: {
    readonly kind: 'refused';
    readonly code: string;
    readonly message: string;
    readonly data?: { readonly retryAfterS: number } | { readonly name: string };
  };
}

function pickClaim(
  imp: z.infer<typeof ImpRows>[number],
  sends: z.infer<typeof SendRows>,
  receives: z.infer<typeof ReceiveRows>,
  starts: z.infer<typeof StartRows>,
): StoredClaim {
  const fail = (detail: string): never => {
    throw new Error(`Cannot convert the claim of imp ${imp.id}: ${detail}.`);
  };

  if (imp.claim_feature !== null || (imp.kind === 'builder' && imp.move_state !== null)) {
    return fail('conflicting claim and legacy ownership');
  }

  const name = imp.project === null ? imp.name : `${imp.project}/${imp.name}`;
  const [ticket] = sends;
  const [start] = starts;

  if (starts.length > 1 || sends.length > 1) {
    return fail('ambiguous send ticket or start');
  }

  if (start !== undefined && ticket !== undefined && start.ticket_id !== ticket.id) {
    requireSameMove(start, ticket);
  }

  return match(imp.move_state)
    .returnType<StoredClaim>()
    .with(null, () => ({
      feature: 'images' as const,
      key: `builder/${imp.id}`,
      ownerMay: 'run' as const,
      hidden: 1 as const,
      refusal: {
        kind: 'refused' as const,
        code: 'PRECONDITION_FAILED',
        message: `${name} is an image builder that impd made for one build; only remove reaches it`,
      },
    }))
    .with('sending', () => {
      if (ticket !== undefined) {
        if (ticket.outcome !== null || (ticket.phase !== 'open' && ticket.phase !== 'fetched')) {
          return fail('sending mark disagrees with the send ticket');
        }

        return buildStoredMove(`leaving/${ticket.id}`, name, 0);
      }

      const key =
        start === undefined
          ? `orphan-start/${imp.id}`
          : buildMoveStartClaimKey(start.id, start.ticket_id ?? undefined);

      return buildStoredMove(key, name, 0);
    })
    .with('moved', () => {
      if (imp.state === 'running' || imp.vm_id !== null) {
        return fail('moved source has a VM');
      }

      if (ticket === undefined) {
        return buildStoredMove(`uncertain/${imp.id}`, name, 1);
      }

      if (
        ticket.outcome !== 'moved' ||
        (ticket.phase !== 'accepted' && ticket.phase !== 'committed')
      ) {
        return fail('moved mark disagrees with the send ticket');
      }

      return {
        feature: 'moves',
        key: `gone/${ticket.id}`,
        ownerMay: 'remove',
        hidden: 1,
        refusal: {
          kind: 'refused',
          code: 'MOVED',
          message: 'Another host owns this imp. Use the destination host.',
          data: { name },
        },
      };
    })
    .with('receiving', () => {
      const live = receives.filter((receive) => receive.committed_at === null);
      const [reverse] = live;
      const linked = receives.find((receive) => receive.id === imp.move_ticket_id);

      if (
        linked !== undefined &&
        (linked.committed_at !== null || (linked.imp_id !== null && linked.imp_id !== imp.id))
      ) {
        return fail(`receiving mark disagrees with receive ticket ${linked.id}`);
      }

      const other = live.find((receive) => receive.id !== imp.move_ticket_id);

      if (imp.move_ticket_id !== null && other !== undefined) {
        return fail(
          `receive ticket ${other.id} names this imp, but the imp names ticket ${imp.move_ticket_id}`,
        );
      }

      if (imp.move_ticket_id === null && live.length > 1) {
        return fail('ambiguous receive tickets');
      }

      const receiveID = imp.move_ticket_id ?? reverse?.id;
      const key = receiveID === undefined ? `orphan-arrival/${imp.id}` : `arriving/${receiveID}`;

      return {
        feature: 'moves',
        key,
        ownerMay: 'keep',
        hidden: 1,
        refusal: {
          kind: 'refused',
          code: 'ARRIVING',
          message: `${name} is arriving from another host`,
          data: { name },
        },
      };
    })
    .exhaustive();
}

function buildStoredMove(key: string, name: string, hidden: 0 | 1): StoredClaim {
  return {
    feature: 'moves',
    key,
    ownerMay: 'keep',
    hidden,
    refusal: {
      kind: 'refused',
      code: 'MOVING',
      message: `${name} is moving between hosts; try again in 30 s`,
      data: { retryAfterS: 30 },
    },
  };
}
