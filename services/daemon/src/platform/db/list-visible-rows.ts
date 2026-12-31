import type { ImpAttributes } from '@impz/api';

// what a grant can select an imp by, beside its name
export type AuditedImpFields = Readonly<Pick<ImpAttributes, 'project' | 'owner' | 'labels'>>;

// The imp an audit row names, as the row records it. A row from before impd recorded a project, or
// a call that named no imp, has nulls. A row that recorded no labels has none.
export interface AuditedImpRef extends AuditedImpFields {
  readonly id: string | null;
  readonly name: string | null;
}

const PAGE_SIZE = 1000;

// The newest `limit` rows that `isVisible` accepts, or the newest `limit` rows when it is null.
// `readPage` returns rows newest first, each with an `id` below `beforeId` when one is given.
export async function listVisibleRows<Row extends { readonly id: number }>(
  readPage: (beforeId: number | null, size: number) => Promise<Row[]>,
  isVisible: ((row: Row) => boolean) | null,
  limit: number,
): Promise<Row[]> {
  if (isVisible === null) {
    return readPage(null, limit);
  }

  const visible: Row[] = [];
  let beforeId: number | null = null;

  while (visible.length < limit) {
    const page = await readPage(beforeId, PAGE_SIZE);

    for (const row of page) {
      if (visible.length < limit && isVisible(row)) {
        visible.push(row);
      }
    }

    const last = page.at(-1);

    if (page.length < PAGE_SIZE || last === undefined) {
      break;
    }

    beforeId = last.id;
  }

  return visible;
}
