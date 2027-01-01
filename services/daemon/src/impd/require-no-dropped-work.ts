import * as z from 'zod';
import droppedWork from '../platform/db/operations/dropped-work.json' with { type: 'json' };

const OpenWorkSchema = z.array(
  z.object({
    id: z.string(),
    kind: z.string(),
    impID: z.string().nullable(),
    impName: z.string().nullable(),
  }),
);

// Refuses a database with open work of a kind that this impd has no steps for. The release that
// stored the work can still finish it, so nothing may change before the check.
export async function requireNoDroppedWork(
  tables: readonly string[],
  read: (query: string) => Promise<unknown>,
): Promise<void> {
  if (!tables.includes('operations') || !tables.includes('imps')) {
    return;
  }

  const kinds = droppedWork.map((dropped) => `'${dropped.kind}'`).join(', ');

  const rows = await read(`
    SELECT operations.id, operations.kind, operations.target_id AS impID, imps.name AS impName
    FROM operations LEFT JOIN imps ON imps.id = operations.target_id
    WHERE operations.state IN ('queued', 'running') AND operations.kind IN (${kinds})
    ORDER BY operations.id
  `);

  const open = OpenWorkSchema.parse(rows);

  if (open.length > 0) {
    throw new Error(
      `cannot upgrade this host while it has work that this impd can't finish. Run the release it ran before, settle each of these, then upgrade: ${open.map((work) => formatOpenWork(work)).join('; ')}`,
    );
  }
}

function formatOpenWork(work: Readonly<z.infer<typeof OpenWorkSchema>[number]>): string {
  const settle = droppedWork.find((dropped) => dropped.kind === work.kind)?.settle ?? '';

  return `imp ${work.impName ?? 'that is gone'} (${work.impID ?? 'no ID'}) has the open ${work.kind} ${work.id}: ${settle}`;
}
