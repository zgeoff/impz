import { existsSync } from 'node:fs';
import { readOpenOperations } from '@impz/durable';
import type { Operation } from '@impz/durable';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { KyselyPlugin } from 'kysely';
import { MOVE_RECEIVE_KIND } from '../../features/moves/move-receive-progress';
import { MOVE_START_KIND } from '../../features/moves/move-start-kind';
import type { ArtifactRow } from '../../platform/db/artifact-row';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { OPERATION_HOLDER_PREFIX } from '../../vm/storage/artifacts/constants';
import { toArtifact } from '../../vm/storage/artifacts/to-artifact';
import { runSql } from '../platform/run-sql';

interface MoveHost extends Pick<TestImpd, 'storage' | 'diskBudget'> {
  readonly db: ImpQueries;
}

const PASS_THROUGH: KyselyPlugin = {
  transformQuery: (args) => args.node,
  transformResult: (args) => Promise.resolve(args.result),
};

// Throws, naming each fault, unless the imp runs on at most one host, a host has its files, and no
// ticket, hold, staged imp, set index or room hold is left that no live operation or ticket owns.
// Call it right after a restart, while the move runs, and once it has settled.
export async function requireOneMoveOwner(
  source: Readonly<MoveHost>,
  target: Readonly<MoveHost>,
  name: string,
): Promise<void> {
  const hosts = [
    { label: 'source', host: source },
    { label: 'target', host: target },
  ] as const;

  const faults: string[] = [];
  const runnable: string[] = [];
  const hasFiles: boolean[] = [];

  for (const entry of hosts) {
    const pendingBefore = await readPendingBytes(entry.host);

    // One transaction reads the rows as one moment of the host. A test's operation killer wraps only
    // `transaction`, which never answers once it has killed, and `withPlugin` reaches past it.
    const snapshot = await entry.host.db
      .withPlugin(PASS_THROUGH)
      .transaction()
      .execute((trx) => readSnapshot(trx));

    const pendingAfter = await readPendingBytes(entry.host);
    const hasHostFiles = await checkFiles(entry.host, snapshot, name);

    if (snapshot.imps.some((imp) => imp.name === name && imp.moveState === null)) {
      runnable.push(entry.label);
    }

    hasFiles.push(hasHostFiles);
    faults.push(...collectLeftovers(entry.label, snapshot, Math.min(pendingBefore, pendingAfter)));
  }

  if (runnable.length > 1) {
    faults.push(`${name} is runnable on ${runnable.join(' and ')}`);
  }

  if (!hasFiles.includes(true)) {
    faults.push(`no host has the files of ${name}`);
  }

  if (faults.length > 0) {
    throw new Error(`the move of ${name} left a bad state: ${faults.join('; ')}`);
  }
}

async function readPendingBytes(host: Readonly<MoveHost>): Promise<number> {
  const status = await host.diskBudget.readStatus();

  return status.pendingBytes;
}

interface Snapshot {
  readonly imps: readonly ImpRecord[];
  readonly operations: readonly Operation[];
  readonly receiveTickets: readonly MoveTicketRow[];
  readonly sendTickets: readonly Readonly<{ id: string; setName: string; impName: string }>[];

  // the send tickets with no `aborted` outcome whose done has not finished
  readonly liveSendTicketIds: ReadonlySet<string>;
  readonly sets: readonly Readonly<{ name: string; holder: string }>[];
  readonly holders: readonly string[];

  // each ready move-disk artifact once per holder
  readonly moveDisks: readonly Readonly<ArtifactRow & { holder: string }>[];
}

async function readSnapshot(db: ImpQueries): Promise<Snapshot> {
  const imps = await listImps(db);
  const operations = await readOpenOperations(db);
  const receiveTickets = await listMoveTickets(db);

  const sent = await runSql(
    db,
    `SELECT t.id, t.set_name, t.imp_name,
       CASE WHEN t.done_at IS NULL AND (o.outcome IS NULL OR o.outcome != 'aborted')
         THEN 'live' ELSE 'ended' END AS life
     FROM move_send_tickets t
     LEFT JOIN move_send_outcomes o ON o.ticket_id = t.id`,
  );

  const sets = await runSql(db, "SELECT name, holder FROM set_indexes WHERE name LIKE 'move/%'");

  const holders = await runSql(
    db,
    "SELECT DISTINCT holder FROM artifact_holders WHERE holder LIKE 'set:move/%' OR holder LIKE 'set:move-receive/%' OR holder LIKE 'operation:%'",
  );

  const moveDisks = await db
    .selectFrom('artifacts')
    .innerJoin('artifact_holders', 'artifact_holders.artifact_id', 'artifacts.id')
    .selectAll('artifacts')
    .select('artifact_holders.holder')
    .where('artifacts.kind', '=', 'move-disk')
    .where('artifacts.state', '=', 'ready')
    .execute();

  return {
    imps,
    operations,
    receiveTickets,
    sendTickets: sent.map((row) => ({
      id: pickColumn(row, 'id'),
      setName: pickColumn(row, 'set_name'),
      impName: pickColumn(row, 'imp_name'),
    })),
    liveSendTicketIds: new Set(
      sent.filter((row) => pickColumn(row, 'life') === 'live').map((row) => pickColumn(row, 'id')),
    ),
    sets: sets.map((row) => ({ name: pickColumn(row, 'name'), holder: pickColumn(row, 'holder') })),
    holders: holders.map((row) => pickColumn(row, 'holder')),
    moveDisks,
  };
}

function pickColumn(row: unknown, column: string): string {
  return typeof row === 'object' && row !== null && column in row
    ? String(Reflect.get(row, column))
    : '';
}

// The host has the imp's files when one of its imp rows has its disk, or when it holds the disk
// artifact of a move of the imp
async function checkFiles(
  host: Readonly<MoveHost>,
  snapshot: Snapshot,
  name: string,
): Promise<boolean> {
  const named = snapshot.imps.filter((imp) => imp.name === name);

  if (named.some((imp) => existsSync(host.storage.resolveImpPaths(imp.id).disk))) {
    return true;
  }

  const namedIds = new Set(named.map((imp) => imp.id));

  const startIds = snapshot.operations
    .filter(
      (operation) =>
        operation.kind === MOVE_START_KIND &&
        namedIds.has(pickParam(operation.params, 'impId') ?? ''),
    )
    .map((operation) => pickParam(operation.result, 'ticketId'));

  const ticketIds = new Set([
    ...snapshot.sendTickets.filter((ticket) => ticket.impName === name).map((ticket) => ticket.id),
    ...snapshot.receiveTickets.filter((ticket) => ticket.name === name).map((ticket) => ticket.id),
    ...startIds,
  ]);

  const disks = snapshot.moveDisks.filter((disk) => {
    const ticketId = pickHolderTicketId(disk.holder);

    return ticketId !== undefined && ticketIds.has(ticketId);
  });

  for (const disk of disks) {
    const state = await host.storage.readPartState(toArtifact(disk).storageKey, 'disk');

    if (state === 'present') {
      return true;
    }
  }

  return false;
}

function pickParam(value: unknown, key: string): string | undefined {
  return typeof value === 'object' && value !== null && key in value
    ? String(Reflect.get(value, key))
    : undefined;
}

const SEND_HOLDER_PREFIX = 'set:move/';
const RECEIVE_HOLDER_PREFIX = 'set:move-receive/';

function pickHolderTicketId(holder: string): string | undefined {
  if (holder.startsWith(SEND_HOLDER_PREFIX)) {
    return holder.slice(SEND_HOLDER_PREFIX.length);
  }

  return holder.startsWith(RECEIVE_HOLDER_PREFIX)
    ? holder.slice(RECEIVE_HOLDER_PREFIX.length)
    : undefined;
}

function collectLeftovers(label: string, snapshot: Snapshot, pendingBytes: number): string[] {
  const faults: string[] = [];

  const receiveIds = new Set(
    snapshot.operations
      .filter((operation) => operation.kind === MOVE_RECEIVE_KIND)
      .map((operation) => pickParam(operation.params, 'ticketId')),
  );

  const startIds = collectStartTicketIds(snapshot.operations);

  const liveOperationIds = new Set(snapshot.operations.map((operation) => operation.id));

  for (const ticket of snapshot.receiveTickets) {
    if (!receiveIds.has(ticket.id)) {
      faults.push(`${label} keeps the ticket ${ticket.id} that no live operation names`);
    }
  }

  for (const imp of snapshot.imps.filter((candidate) => candidate.moveState === 'receiving')) {
    const isNamed = snapshot.receiveTickets.some(
      (ticket) => ticket.id === imp.moveTicketId || ticket.imp_id === imp.id,
    );

    if (!isNamed) {
      faults.push(`${label} keeps the staged imp ${imp.name} that no ticket names`);
    }
  }

  // a move-start operation publishes its set before it records the ticket that names the set
  const liveSets = new Set([
    ...snapshot.sendTickets
      .filter((ticket) => snapshot.liveSendTicketIds.has(ticket.id))
      .map((ticket) => ticket.setName),
    ...[...startIds].map((ticketId) => `move/${ticketId}`),
  ]);

  for (const set of snapshot.sets) {
    if (!liveSets.has(set.name)) {
      faults.push(`${label} keeps the set ${set.name} that no live send ticket names`);
    }
  }

  const setHolders = new Set(snapshot.sets.map((set) => set.holder));

  for (const holder of snapshot.holders) {
    const isOwned = isHolderOwned(holder, { setHolders, receiveIds, startIds, liveOperationIds });

    if (!isOwned) {
      faults.push(`${label} keeps the hold ${holder} that nothing names`);
    }
  }

  const hasOwner =
    snapshot.operations.length > 0 ||
    snapshot.receiveTickets.length > 0 ||
    snapshot.liveSendTicketIds.size > 0;

  if (pendingBytes !== 0 && !hasOwner) {
    faults.push(`${label} holds room of ${String(pendingBytes)} bytes for no operation`);
  }

  return faults;
}

// the ticket that each open move-start operation has opened so far
function collectStartTicketIds(operations: readonly Operation[]): Set<string> {
  return new Set(
    operations
      .filter((operation) => operation.kind === MOVE_START_KIND)
      .map((operation) => pickParam(operation.result, 'ticketId'))
      .filter((ticketId) => ticketId !== undefined),
  );
}

// An operation hold is owned while its operation is open. A receiver's set hold is owned while a
// live receive names its ticket, and a sender's while a set index or an open move-start names it.
function isHolderOwned(
  holder: string,
  owners: Readonly<{
    setHolders: ReadonlySet<string>;
    receiveIds: ReadonlySet<string | undefined>;
    startIds: ReadonlySet<string>;
    liveOperationIds: ReadonlySet<string>;
  }>,
): boolean {
  if (holder.startsWith(OPERATION_HOLDER_PREFIX)) {
    return owners.liveOperationIds.has(holder.slice(OPERATION_HOLDER_PREFIX.length));
  }

  if (holder.startsWith(RECEIVE_HOLDER_PREFIX)) {
    return owners.receiveIds.has(holder.slice(RECEIVE_HOLDER_PREFIX.length));
  }

  return (
    owners.setHolders.has(holder) || owners.startIds.has(holder.slice(SEND_HOLDER_PREFIX.length))
  );
}
