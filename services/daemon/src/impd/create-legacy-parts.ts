import type { EgressPolicy } from '@impz/api';
import * as z from 'zod';
import { buildRefused } from '../core/build-refused';
import { definePart } from '../core/define-part';
import { getOpenTrx } from '../core/front/create-transactions';
import type { Feature, Json, StoredPart } from '../core/types';
import { parseEgressPolicy } from '../platform/db/parse-egress-policy';
import { parseStoredPolicy } from '../platform/db/read-egress-policy';

// What today's layers keep about an imp, as parts, until each layer is a feature with its own
export function createLegacyParts(): Feature[] {
  return [
    { name: 'egress-policy', part: buildPolicyPart() },
    { name: 'public-exposure', part: buildExposurePart() },
    { name: 'grants', part: buildDroppedPart('grants') },
    { name: 'leases', part: buildDroppedPart('imp_leases') },
    { name: 'networks', part: buildDroppedPart('network_members') },
  ];
}

const PolicySchema = z.object({ mode: z.string(), allow: z.array(z.json()) });

function buildPolicyPart(): StoredPart {
  return definePart<Json>({
    name: 'egress-policy',
    initial: null,
    parse: (value) => value,
    read: async (trx, id) => {
      const row = await getOpenTrx(trx)
        .db.selectFrom('imps')
        .select(['egress_policy', 'egress_allow'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

      const policy = parseStoredPolicy(row.egress_policy, row.egress_allow);

      return z.json().parse({ mode: policy.mode, allow: policy.allow });
    },
    write: async (trx, imp, value) => {
      const parsed = PolicySchema.safeParse(value);

      const policy: EgressPolicy | null = parsed.success
        ? parseEgressPolicy(parsed.data.mode, parsed.data.allow)
        : null;

      if (policy === null) {
        return buildRefused('BAD_REQUEST', 'this host cannot read the egress policy of the imp');
      }

      await getOpenTrx(trx)
        .db.updateTable('imps')
        .set({ egress_policy: policy.mode, egress_allow: JSON.stringify(policy.allow) })
        .where('id', '=', imp.id)
        .execute();

      return [];
    },
    rules: { fork: 'silent', move: 'carry', backup: 'carry' },
  });
}

function buildExposurePart(): StoredPart {
  return definePart<Json>({
    name: 'public-exposure',
    initial: 'tailnet',
    parse: (value) => value,
    read: async (trx, id) => {
      const row = await getOpenTrx(trx)
        .db.selectFrom('imps')
        .select('exposure')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

      return row.exposure;
    },
    write: () => Promise.resolve([]),
    rules: { fork: 'silent', move: 'refuse', backup: 'silent' },
  });
}

function buildDroppedPart(table: 'grants' | 'imp_leases' | 'network_members'): StoredPart {
  return definePart<Json>({
    name: table,
    initial: 0,
    parse: (value) => value,
    read: async (trx, id) => {
      const rows = await getOpenTrx(trx)
        .db.selectFrom(table)
        .select('imp_id')
        .where('imp_id', '=', id)
        .execute();

      return rows.length;
    },
    write: () => Promise.resolve([]),
    rules: { fork: 'silent', move: 'drop', backup: 'drop' },
  });
}
