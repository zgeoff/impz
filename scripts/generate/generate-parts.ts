import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { transform } from '@zgeoff/format-codemod';
import { format } from 'oxfmt';
import invariant from 'tiny-invariant';
import { generatePublicApi } from './generate-public-api';
import { readPartFolders } from './read-part-folders';
import { readPartTables } from './read-part-tables';

export async function generateParts(source: string, output: string): Promise<void> {
  const folders = readPartFolders(source);
  const tables = readPartTables(source, folders);
  const inventory = join(output, 'impd/generated-parts');

  mkdirSync(inventory, { recursive: true });
  writeFileSync(join(inventory, 'folders.json'), `${JSON.stringify(folders, null, 2)}\n`);

  await writeModule(join(inventory, 'part-columns.ts'), tables.inventory);

  for (const [folder, content] of tables.modules) {
    const path = join(output, folder, 'generated-tables.ts');

    if (content === null) {
      rmSync(path, { force: true });
    } else {
      mkdirSync(join(output, folder), { recursive: true });

      await writeModule(path, content);
    }
  }
}

async function writeModule(path: string, content: string) {
  const result = await format(path, content, { singleQuote: true, printWidth: 100 });

  invariant(result.errors.length === 0, `Cannot format ${path}`);

  const padded = transform(result.code, { filename: path });

  invariant(padded.parseError === null, padded.parseError ?? 'Invalid table module');
  writeFileSync(path, padded.output);
}

if (import.meta.main) {
  const source = join(import.meta.dir, '../../services/daemon/src');

  await generateParts(source, source);
  await generatePublicApi(source, join(import.meta.dir, '../../libs/api/src/generated'));
}
