import { expect, test } from 'bun:test';
import { listVisibleRows } from './list-visible-rows';

interface Row {
  readonly id: number;
  readonly hidden: boolean;
}

// rows 1..count, newest first
function setupTest(count: number, isHidden: (id: number) => boolean) {
  const pages: { beforeId: number | null; size: number }[] = [];

  return {
    pages,
    readPage: (beforeId: number | null, size: number): Promise<Row[]> => {
      pages.push({ beforeId, size });

      const rows: Row[] = [];

      for (let id = beforeId === null ? count : beforeId - 1; id >= 1 && rows.length < size; id--) {
        rows.push({ id, hidden: isHidden(id) });
      }

      return Promise.resolve(rows);
    },
  };
}

test('#listVisibleRows reads one page of the limit when no filter is given', async () => {
  const ctx = setupTest(50, () => false);

  const rows = await listVisibleRows(ctx.readPage, null, 3);

  expect(rows.map((row) => row.id)).toStrictEqual([50, 49, 48]);
  expect(ctx.pages).toStrictEqual([{ beforeId: null, size: 3 }]);
});

test('#listVisibleRows reads further pages until the limit is filled with visible rows', async () => {
  const ctx = setupTest(3000, (id) => id > 100);

  const rows = await listVisibleRows(ctx.readPage, (row) => !row.hidden, 2);

  expect(rows.map((row) => row.id)).toStrictEqual([100, 99]);
  expect(ctx.pages.map((page) => page.beforeId)).toStrictEqual([null, 2001, 1001]);
});

test('#listVisibleRows stops at the end of the rows with fewer than the limit', async () => {
  const ctx = setupTest(5, (id) => id !== 2);

  const rows = await listVisibleRows(ctx.readPage, (row) => !row.hidden, 10);

  expect(rows.map((row) => row.id)).toStrictEqual([2]);
});
