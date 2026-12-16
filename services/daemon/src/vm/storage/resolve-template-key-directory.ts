import { join } from 'node:path';
import { buildTemplateStageDirectory, buildTemplatesDir } from './build-imp-paths';
import type { ParsedStorageKey } from './types';

type TemplateKey = Extract<ParsedStorageKey, { kind: 'legacy-template' | 'template-stage' }>;

// The folder of a template key: the folder that an older impd built the template in, and the
// snapshot folder of a build that has not committed.
export function resolveTemplateKeyDirectory(
  dataDir: string,
  parsed: Readonly<TemplateKey>,
): string {
  return parsed.kind === 'legacy-template'
    ? join(buildTemplatesDir(dataDir), parsed.key)
    : buildTemplateStageDirectory(dataDir, parsed.buildId);
}
