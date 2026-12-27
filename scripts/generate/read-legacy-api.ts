import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';

const names = z.array(z.string());

const InventorySchema = z.strictObject({
  groups: names,
  paths: names,
  fields: names,
  flags: names,
  errors: names,
  reserved: names,
});

export type LegacyApi = z.infer<typeof InventorySchema>;

// The old contracts already include the joined imp and error schemas. Read them with no
// migrated parts, even when the previous generated tree is missing or imports retired files.
export async function readLegacyApi(): Promise<LegacyApi> {
  const entry = fileURLToPath(import.meta.resolve('@impz/api/legacy'));
  const source = dirname(dirname(entry));
  const root = mkdtempSync(join(tmpdir(), 'imp-api-inventory-'));

  try {
    const generated = join(source, 'generated');

    cpSync(source, join(root, 'src'), {
      recursive: true,
      filter: (path) => path !== generated && !path.endsWith('.test.ts'),
    });

    symlinkSync(join(source, '../node_modules'), join(root, 'node_modules'));
    mkdirSync(join(root, 'src/generated'));

    writeFileSync(
      join(root, 'src/generated/public-parts.ts'),
      'export const partFlagSchemas = {}; export const partFields = {}; export const partErrors = {}; export const partStopErrors = {};',
    );

    const modulePath = join(root, 'src', relative(source, entry));

    const inventory: unknown = await import(pathToFileURL(modulePath).href);

    invariant(isRecord(inventory), 'Missing legacy contract');

    return InventorySchema.parse(inventory['legacyInventory']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
