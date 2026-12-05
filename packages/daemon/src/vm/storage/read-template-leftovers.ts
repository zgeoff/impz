import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildTemplatesDir } from './build-imp-paths';
import { buildLegacyTemplateKey } from './build-legacy-template-key';
import { collectTemplateLeftovers } from './collect-template-leftovers';
import type { LiveStorage } from './storage-backend';

export interface TemplateLeftover {
  readonly kind: 'artifact';
  readonly id: string;
  readonly directory: string;
}

// the template folders in the templates folder that no row names, sorted
export function readTemplateLeftovers(
  dataDir: string,
  live: Pick<LiveStorage, 'templateKeys'>,
): TemplateLeftover[] {
  const root = buildTemplatesDir(dataDir);
  const names = existsSync(root) ? readdirSync(root).toSorted() : [];

  return collectTemplateLeftovers(names, live).map((key) => ({
    kind: 'artifact',
    id: buildLegacyTemplateKey(key),
    directory: join(root, key),
  }));
}
