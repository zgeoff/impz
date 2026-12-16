import type { BrokerRule, GrantScope } from '@impz/api';
import type { ImpDatabase } from './open-database';
import { parseRules, parseScope } from './parse-secret-columns';

export async function listAllGrantedRules(db: ImpDatabase): Promise<
  {
    readonly impId: string;
    readonly secretName: string;
    readonly generation: string;
    readonly scope: GrantScope | null;
    readonly rule: BrokerRule;
  }[]
> {
  const rows = await db
    .selectFrom('grants')
    .innerJoin('secrets', (join) =>
      join
        .onRef('secrets.name', '=', 'grants.secret_name')
        .onRef('secrets.generation', '=', 'grants.secret_generation'),
    )
    .select([
      'grants.imp_id',
      'secrets.name',
      'secrets.generation',
      'secrets.rules',
      'grants.scope',
    ])
    .execute();

  return rows.flatMap((row) =>
    parseRules(row.rules).map((rule) => ({
      impId: row.imp_id,
      secretName: row.name,
      generation: row.generation,
      scope: parseScope(row.scope),
      rule,
    })),
  );
}
