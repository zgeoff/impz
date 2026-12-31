import type { EgressPolicy } from '@impz/api';
import type { Selectable } from 'kysely';
import { defineCopyPart } from '../../core/definition/define-copy-part';
import type { CopyPath } from '../../core/definition/define-copy-part';
import type { DB } from './db';
import type { ImpDatabase, ImpQueries } from './open-database';
import { parseEgressPolicy } from './parse-egress-policy';
import type { ImpTransaction } from './with-imp-transaction';

export interface EgressSlot {
  readonly impId: string;
  readonly name: string;
  readonly slot: number;
  readonly guestIp: string;
  readonly policy: EgressPolicy;
  readonly isBuilder: boolean;
}

// none blocks everything: a value impd did not write fails closed
const CLOSED: EgressPolicy = { mode: 'none', allow: [] };

const networkPolicyPart = defineCopyPart('network-policy', {
  twin: 'carry',
  same: 'carry',
  kept: 'carry',
});

interface CopyPolicy<Mode extends string> {
  readonly mode: Mode;
  readonly allow: readonly string[];
  readonly networks?: readonly string[];
}

export function pickCopyPolicy<Mode extends string>(path: CopyPath, policy: CopyPolicy<Mode>) {
  return networkPolicyPart.pick(path, {
    ...policy,
    networks: path === 'kept' ? (policy.networks ?? []) : [],
  }).value;
}

export function parseStoredPolicy(mode: string, allow: string): EgressPolicy {
  try {
    const list: unknown = JSON.parse(allow);

    return parseEgressPolicy(mode, list) ?? CLOSED;
  } catch {
    return CLOSED;
  }
}

export async function readEgressPolicy(
  db: ImpQueries,
  impId: string,
): Promise<EgressPolicy | undefined> {
  const row = await db
    .selectFrom('imps')
    .select(['egress_policy', 'egress_allow'])
    .where('id', '=', impId)
    .executeTakeFirst();

  return row === undefined ? undefined : parseStoredPolicy(row.egress_policy, row.egress_allow);
}

export async function writeEgressPolicy(
  trx: ImpTransaction,
  impId: string,
  policy: EgressPolicy,
): Promise<void> {
  await trx
    .updateTable('imps')
    .set({ egress_policy: policy.mode, egress_allow: JSON.stringify(policy.allow) })
    .where('id', '=', impId)
    .execute();
}

const EGRESS_COLUMNS = [
  'id',
  'name',
  'slot',
  'ip',
  'egress_policy',
  'egress_allow',
  'claim_feature',
  'claim_key',
] as const;

export async function readEgressSlot(
  db: ImpQueries,
  impId: string,
): Promise<EgressSlot | undefined> {
  const row = await db
    .selectFrom('imps')
    .select(EGRESS_COLUMNS)
    .where('id', '=', impId)
    .executeTakeFirst();

  return row === undefined ? undefined : toEgressSlot(row);
}

export async function listEgressSlots(db: ImpDatabase): Promise<EgressSlot[]> {
  const rows = await db.selectFrom('imps').select(EGRESS_COLUMNS).orderBy('slot').execute();

  return rows.map((row) => toEgressSlot(row));
}

function toEgressSlot(
  row: Readonly<Pick<Selectable<DB['imps']>, (typeof EGRESS_COLUMNS)[number]>>,
): EgressSlot {
  return {
    impId: row.id,
    name: row.name,
    slot: row.slot,
    guestIp: row.ip,
    policy: parseStoredPolicy(row.egress_policy, row.egress_allow),
    isBuilder: row.claim_feature === 'images' && row.claim_key === `builder/${row.id}`,
  };
}
