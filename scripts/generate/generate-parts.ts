import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generatePublicApi } from './generate-public-api';
import { readPartFolders } from './read-part-folders';

export function generateParts(source: string, output: string): void {
  const folders = readPartFolders(source);

  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, 'folders.json'), `${JSON.stringify(folders, null, 2)}\n`);
}

if (import.meta.main) {
  const source = join(import.meta.dir, '../../services/daemon/src');

  generateParts(source, join(source, 'impd/generated-parts'));

  await generatePublicApi(source, join(import.meta.dir, '../../libs/api/src/generated'));
}
