import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as z from 'zod';
import { readPublicParts } from './read-public-parts';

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

const LegacyModuleSchema = z.object({ legacyInventory: InventorySchema });

const TargetSchemasSchema = z.object({
  ImpRefSchema: z.instanceof(z.ZodType),
  NameSchema: z.instanceof(z.ZodType),
});

// The old contracts and a part's declaration can both hold the joined imp and error schemas. Read
// them with no migrated parts, even when the previous generated tree is missing or imports retired
// files.
export async function readPublicApiSource(partsSource: string) {
  const entry = fileURLToPath(import.meta.resolve('@impz/api/legacy'));
  const source = dirname(dirname(entry));
  const root = mkdtempSync(join(tmpdir(), 'imp-api-inventory-'));

  try {
    const generated = join(source, 'generated');

    cpSync(source, join(root, 'src'), {
      recursive: true,
      filter: (path) => path !== generated && !path.endsWith('.test.ts'),
    });

    // a part's import of the API by its name lands in this copy
    copyFileSync(join(source, '../package.json'), join(root, 'package.json'));
    symlinkSync(join(source, '../node_modules'), join(root, 'node_modules'));
    mkdirSync(join(root, 'src/generated'));

    writeFileSync(
      join(root, 'src/generated/public-parts.ts'),
      'export const partErrors = {}; export const partClaimErrors = {}; export const partStopErrors = {};',
    );

    writeFileSync(
      join(root, 'src/generated/part-flag-schemas.ts'),
      'export const partFlagSchemas = {};',
    );

    writeFileSync(join(root, 'src/generated/part-fields.ts'), 'export const partFields = {};');

    const legacyPath = join(root, 'src', relative(source, entry));

    const legacyModule: unknown = await import(pathToFileURL(legacyPath).href);

    const legacy = LegacyModuleSchema.parse(legacyModule).legacyInventory;

    const publicModule: unknown = await import(
      pathToFileURL(join(root, 'src/public/index.ts')).href
    );

    const schemas = TargetSchemasSchema.parse(publicModule);

    const parts = await readPublicParts(partsSource, join(root, 'parts'));

    return { legacy, parts, schemas };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
