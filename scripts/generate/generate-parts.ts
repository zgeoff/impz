import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { transform } from '@zgeoff/format-codemod';
import { format } from 'oxfmt';
import invariant from 'tiny-invariant';
import { generatePublicApi } from './generate-public-api';
import { readPartFolders } from './read-part-folders';
import { readPartMigrations } from './read-part-migrations';
import { readPartTables } from './read-part-tables';
import { writeGeneratedFile } from './write-generated-file';

export async function generateParts(
  source: string,
  output: string,
  mode: 'write' | 'check' = 'write',
): Promise<void> {
  const folders = readPartFolders(source);
  const tables = readPartTables(source, folders);
  const migrations = readPartMigrations(source, folders);
  const inventory = join(output, 'impd/generated-parts');

  if (existsSync(inventory)) {
    for (const entry of readdirSync(inventory, { withFileTypes: true })) {
      invariant(
        entry.isFile() &&
          (entry.name === 'folders.json' ||
            entry.name === 'part-columns.ts' ||
            entry.name === 'part-migrations.ts'),
        `Unexpected inventory entry: ${join(inventory, entry.name)}`,
      );
    }
  }

  await writeGeneratedFile(
    join(inventory, 'folders.json'),
    `${JSON.stringify(folders, null, 2)}\n`,
    mode,
  );

  await writeModule(join(inventory, 'part-columns.ts'), tables.inventory, mode);
  await writeModule(join(inventory, 'part-migrations.ts'), migrations.parts, mode);

  await writeModule(
    join(output, 'platform/db/generated-core-migrations.ts'),
    migrations.core,
    mode,
  );

  for (const [folder, content] of tables.modules) {
    const path = join(output, folder, 'generated-tables.ts');

    if (content === null) {
      await writeGeneratedFile(path, null, mode);

      continue;
    }

    await writeModule(path, content, mode);
  }
}

async function writeModule(path: string, content: string, mode: 'write' | 'check') {
  const result = await format(path, content, { singleQuote: true, printWidth: 100 });

  invariant(result.errors.length === 0, `Cannot format ${path}`);

  const padded = transform(result.code, { filename: path });

  invariant(padded.parseError === null, padded.parseError ?? 'Invalid table module');

  await writeGeneratedFile(path, padded.output, mode);
}

if (import.meta.main) {
  const source = join(import.meta.dir, '../../services/daemon/src');
  const mode = process.argv.includes('--check') ? 'check' : 'write';

  await generateParts(source, source, mode);
  await generatePublicApi(source, join(import.meta.dir, '../../libs/api/src/generated'), mode);

  if (process.argv.includes('--schemas')) {
    const renderer = await import('../render-protocol-schema');

    await renderer.runSchemaRenderer();
  }
}
