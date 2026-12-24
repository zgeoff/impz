import type { ImpQueries } from './open-database';

export interface RowCondition {
  readonly column: string;
  readonly is: '=' | '<=' | '>';
  readonly value: unknown;
}

type FeatureRow = Record<string, unknown>;

// The rows of a table that a feature owns. The feature types them: impd's own schema types leave
// them out.
export function listFeatureRows(
  db: ImpQueries,
  table: string,
  conditions: readonly RowCondition[],
): Promise<FeatureRow[]> {
  let query = db.$extendTables<Record<string, FeatureRow>>().selectFrom(table).selectAll();

  for (const condition of conditions) {
    query = query.where(condition.column, getOperator(condition), condition.value);
  }

  return query.execute();
}

// Replaces the row with the same primary key.
export async function writeFeatureRow(
  db: ImpQueries,
  table: string,
  row: Readonly<FeatureRow>,
): Promise<void> {
  await db
    .$extendTables<Record<string, FeatureRow>>()
    .insertInto(table)
    .orReplace()
    .values(row)
    .execute();
}

export async function removeFeatureRows(
  db: ImpQueries,
  table: string,
  conditions: readonly RowCondition[],
): Promise<void> {
  let query = db.$extendTables<Record<string, FeatureRow>>().deleteFrom(table);

  for (const condition of conditions) {
    query = query.where(condition.column, getOperator(condition), condition.value);
  }

  await query.execute();
}

// `is` equals two nulls, which = never does
function getOperator(condition: RowCondition) {
  return condition.is === '=' ? 'is' : condition.is;
}
