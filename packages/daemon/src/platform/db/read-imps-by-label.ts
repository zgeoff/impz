import type { ImpRecord } from './list-imps';
import type { ImpQueries } from './open-database';
import { collectImpsByLabel } from './pick-imp-by-label';
import { toImpRecord } from './to-imp-record';

// Every imp whose host label equals `label`. SQL narrows to the imps whose name opens the label,
// and the label function decides, so no query joins a name and a project itself.
export async function readImpsByLabel(db: ImpQueries, label: string): Promise<ImpRecord[]> {
  const rows = await db
    .selectFrom('imps')
    .selectAll()
    .where((eb) =>
      eb(
        eb.fn('substr', [eb.val(label), eb.val(1), eb.fn('length', ['name'])]),
        '=',
        eb.ref('name'),
      ),
    )
    .execute();

  return collectImpsByLabel(
    rows.map((row) => toImpRecord(row)),
    label,
  );
}
