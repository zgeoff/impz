import { existsSync } from 'node:fs';
import { readOpenOperations } from '@impz/durable';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { MOVE_RECEIVE_KIND } from '../../imp-ops/moves/move-receive-progress';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import { OPERATION_HOLDER_PREFIX } from '../../vm/storage/artifacts/constants';
import { runSql } from '../platform/run-sql';

type MoveHost = Pick<TestImpd, 'db' | 'storage' | 'diskBudget'>;

// Throws, naming each fault, unless the imp runs on at most one host, a host holds its files, and
// no ticket, hold, staged imp, set index or room hold is left that no live operation or ticket
// names. Call it once the move has settled.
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
  const imps: { label: string; imp: ImpRecord; hasFiles: boolean }[] = [];

  for (const entry of hosts) {
    const label = entry.label;
    const host = entry.host;

    const all = await listImps(host.db);

    for (const imp of all.filter((candidate) => candidate.name === name)) {
      imps.push({
        label,
        imp,
        hasFiles: existsSync(host.storage.resolveImpPaths(imp.id).disk),
      });
    }

    faults.push(...(await readLeftovers(label, host, all)));
  }

  const runnable = imps.filter((entry) => entry.imp.moveState === null);

  if (runnable.length > 1) {
    faults.push(`${name} is runnable on ${runnable.map((entry) => entry.label).join(' and ')}`);
  }

  if (!imps.some((entry) => entry.hasFiles)) {
    faults.push(`no host has the files of ${name}`);
  }

  if (faults.length > 0) {
    throw new Error(`the move of ${name} left a bad state: ${faults.join('; ')}`);
  }
}

async function readLeftovers(
  label: string,
  host: Readonly<MoveHost>,
  imps: readonly ImpRecord[],
): Promise<string[]> {
  const faults: string[] = [];

  const operations = await readOpenOperations(host.db, { kind: MOVE_RECEIVE_KIND });

  const ticketIds = new Set(operations.map((operation) => readTicketId(operation.params)));

  const tickets = await listMoveTickets(host.db);

  for (const ticket of tickets) {
    if (!ticketIds.has(ticket.id)) {
      faults.push(`${label} keeps the ticket ${ticket.id} that no live operation names`);
    }
  }

  for (const imp of imps.filter((candidate) => candidate.moveState === 'receiving')) {
    const named = tickets.some(
      (ticket) => ticket.id === imp.moveTicketId || ticket.imp_id === imp.id,
    );

    if (!named) {
      faults.push(`${label} keeps the staged imp ${imp.name} that no ticket names`);
    }
  }

  const sent = await runSql(
    host.db,
    `SELECT t.id, t.set_name FROM move_send_tickets t
     LEFT JOIN move_send_outcomes o ON o.ticket_id = t.id
     WHERE t.done_at IS NULL AND (o.outcome IS NULL OR o.outcome != 'aborted')`,
  );

  const liveSets = new Set(sent.map((row) => readColumn(row, 'set_name')));

  const sets = await runSql(
    host.db,
    "SELECT name, holder FROM set_indexes WHERE name LIKE 'move/%'",
  );

  for (const row of sets) {
    const setName = readColumn(row, 'name');

    if (!liveSets.has(setName)) {
      faults.push(`${label} keeps the set ${setName} that no live send ticket names`);
    }
  }

  const holders = await runSql(
    host.db,
    "SELECT DISTINCT holder FROM artifact_holders WHERE holder LIKE 'set:move/%' OR holder LIKE 'set:move-receive/%' OR holder LIKE 'operation:%'",
  );

  const open = await readOpenOperations(host.db);

  const liveOperationIds = new Set(open.map((operation) => operation.id));
  const setHolders = new Set(sets.map((row) => readColumn(row, 'holder')));

  for (const row of holders) {
    const holder = readColumn(row, 'holder');

    const receiveId = holder.startsWith('set:move-receive/')
      ? holder.slice('set:move-receive/'.length)
      : undefined;

    const isNamed = isHolderNamed(holder, { receiveId, setHolders, ticketIds, liveOperationIds });

    if (!isNamed) {
      faults.push(`${label} keeps the hold ${holder} that nothing names`);
    }
  }

  const status = await host.diskBudget.readStatus();

  if (status.pendingBytes !== 0) {
    faults.push(`${label} holds room of ${String(status.pendingBytes)} bytes for no operation`);
  }

  return faults;
}

function readTicketId(params: unknown): string | undefined {
  return typeof params === 'object' && params !== null && 'ticketId' in params
    ? String(params.ticketId)
    : undefined;
}

function readColumn(row: unknown, column: string): string {
  return typeof row === 'object' && row !== null && column in row
    ? String(Reflect.get(row, column))
    : '';
}

function isHolderNamed(
  holder: string,
  names: Readonly<{
    receiveId: string | undefined;
    setHolders: ReadonlySet<string>;
    ticketIds: ReadonlySet<string | undefined>;
    liveOperationIds: ReadonlySet<string>;
  }>,
): boolean {
  if (holder.startsWith(OPERATION_HOLDER_PREFIX)) {
    return names.liveOperationIds.has(holder.slice(OPERATION_HOLDER_PREFIX.length));
  }

  return names.receiveId === undefined
    ? names.setHolders.has(holder)
    : names.ticketIds.has(names.receiveId);
}
