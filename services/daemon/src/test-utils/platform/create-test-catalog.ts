import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ExtraTablePart } from '../../core/tables/open-table-core';
import { isRefused } from '../../core/tables/refused';
import type { Tables } from '../../core/tables/tables';
import type { ImpID } from '../../core/tables/types';
import type { Impd } from '../../impd/create-impd';

interface CatalogRows {
  readonly own: object;
  readonly perImp: {
    readonly fixture_catalog: { readonly impID: ImpID; readonly item: string };
  };
}

export function createTestCatalog() {
  const store: { tables?: Tables<CatalogRows> } = {};

  const part: ExtraTablePart = {
    feature: 'catalog',
    tables: {
      fixture_catalog: { columns: { impID: 'imp_id', item: 'item' }, rule: 'stays' },
    },
    open: (openTables) => {
      store.tables = openTables<CatalogRows>({
        feature: 'catalog',
        own: {},
        perImp: { fixture_catalog: 'stays' },
      });
    },
  };

  const options = {
    openDatabase: async (now: () => number) => {
      const db = await openMigratedCopy(now);

      try {
        await db.schema
          .createTable('fixture_catalog')
          .addColumn('imp_id', 'text', (column) =>
            column.notNull().references('imps.id').onDelete('cascade'),
          )
          .addColumn('item', 'text', (column) => column.notNull())
          .addPrimaryKeyConstraint('fixture_catalog_pk', ['imp_id', 'item'])
          .execute();
      } catch (error) {
        await db.destroy();

        throw error;
      }

      return db;
    },
    boundaries: { extraTablePart: part },
  } satisfies TestImpdOptions;

  return {
    options,
    add: async (core: Impd['tableCore'], id: string, item: string) => {
      const tables = store.tables;

      invariant(tables);

      await core.transact(async (trx) => {
        const imp = await core.imps.writeImp(trx, { id: toTagged<ImpID>(id), by: 'impd' }, {});

        invariant(!isRefused(imp));

        await tables.putFor(trx, imp, 'fixture_catalog', { item });
      });
    },
    list: async (id: string) => {
      const tables = store.tables;

      invariant(tables);

      const rows = await tables
        .select()
        .from('fixture_catalog')
        .where('impID', '=', toTagged<ImpID>(id))
        .orderBy('item', 'asc')
        .list();

      return rows.map((row) => row.item);
    },
  };
}
