import * as z from 'zod';

export const PageInput = {
  cursor: z
    .string()
    .regex(/^p[1-9]\d{0,7}$/u)
    .optional()
    .describe(
      'The next page from your last call, such as p2. Keep the same filters. Omit to start at the first page.',
    ),
};

export function formatPage<Item>(
  items: readonly Item[],
  cursor: string | undefined,
  format: (item: Item) => string,
): string {
  const page = Number(cursor?.slice(1) ?? 1);
  const start = (page - 1) * 20;
  const rows = items.slice(start, start + 20).map((item) => format(item));

  if (rows.length === 0) {
    return start === 0 ? 'No matches.' : 'No more matches. Omit cursor to start over.';
  }

  if (start + rows.length < items.length) {
    rows.push(
      `Showing ${start + 1}–${start + rows.length} of ${items.length}. Pass cursor "p${page + 1}" for more.`,
    );
  }

  return rows.join('\n');
}
