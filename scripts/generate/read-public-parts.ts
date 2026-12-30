import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PublicPart } from '@impz/api/public';
import invariant from 'tiny-invariant';
import { PublicPartSchema } from './public-part-schema';
import { readPartFolders } from './read-part-folders';
import { readPublicModules } from './read-public-modules';

export interface PublicSource {
  readonly name: string;
  readonly api: PublicPart;
  readonly files: ReadonlyMap<string, string>;
}

// Copies each part's declaration into `scratch`, whose package decides the API schemas it imports.
export async function readPublicParts(
  source: string,
  scratch: string,
): Promise<readonly PublicSource[]> {
  const parts: PublicSource[] = [];

  for (const [name, tree] of Object.entries(readPartFolders(source))) {
    const root = join(source, tree, name);
    const files = readPublicModules(root);
    const copy = join(scratch, name);

    for (const [file, content] of files) {
      await Bun.write(join(copy, file), content);
    }

    const declarations: unknown = await import(pathToFileURL(join(copy, 'public.ts')).href);

    invariant(
      typeof declarations === 'object' && declarations !== null && 'PUBLIC' in declarations,
      `Missing PUBLIC export in ${name}/public.ts`,
    );

    parts.push({ name, files, api: PublicPartSchema.parse(declarations.PUBLIC) });
  }

  return parts;
}
