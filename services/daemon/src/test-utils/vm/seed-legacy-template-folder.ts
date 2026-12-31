import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import type { ArtifactService } from '../../core/files/artifacts/types';
import { buildTemplateTag } from '../../core/life/templates/build-template-tag';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildTemplatesDir } from '../../vm/storage/build-imp-paths';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { runArtifactRetention } from './run-artifact-retention';

interface LegacyTemplateDeps {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly artifacts: Pick<ArtifactService, 'readTagged' | 'releaseArtifact'>;
  readonly storage: Pick<StorageBackend, 'openPart' | 'removeArtifact'>;
}

// A boot template as an older impd left it: a folder of its key in the templates folder with its
// files and a `meta.json`, and no artifact. No code makes this state any more, so the seed carries
// the template that a build made over to that layout, then lets retention take the artifact.
export async function seedLegacyTemplateFolder(
  deps: Readonly<LegacyTemplateDeps>,
  key: string,
  options: Readonly<{ isMetaWritten?: boolean }> = {},
): Promise<string> {
  const tagged = await deps.artifacts.readTagged(buildTemplateTag(key));

  invariant(tagged, `no boot template is tagged ${key}`);

  const directory = join(buildTemplatesDir(deps.dataDir), key);

  mkdirSync(directory, { recursive: true });

  for (const part of ['vmstate', 'mem'] as const) {
    const source = await deps.storage.openPart(tagged.storageKey, part);

    copyFileSync(source, join(directory, part));
  }

  if (options.isMetaWritten !== false) {
    writeFileSync(join(directory, 'meta.json'), JSON.stringify(tagged.meta, null, 2));
  }

  await deps.artifacts.releaseArtifact(tagged.id, { tag: buildTemplateTag(key) });

  await runArtifactRetention(deps);

  return directory;
}
