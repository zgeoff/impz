import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { transform } from '@zgeoff/format-codemod';
import { format } from 'oxfmt';
import invariant from 'tiny-invariant';
import { readLegacyApi } from './read-legacy-api';
import { readPublicParts } from './read-public-parts';
import { renderPublicApi } from './render-public-api';
import { resolvePublicApi } from './resolve-public-api';

export async function generatePublicApi(source: string, output: string): Promise<void> {
  const parts = await readPublicParts(source);
  const legacy = await readLegacyApi();

  const files = renderPublicApi(resolvePublicApi(parts, legacy));
  const config = { singleQuote: true, printWidth: 100 };

  for (const [file, content] of files) {
    if (file.includes('/')) {
      continue;
    }

    const result = await format(file, content, config);

    invariant(result.errors.length === 0, `Cannot format ${file}`);

    const padded = transform(result.code, { filename: file });

    invariant(padded.parseError === null, padded.parseError ?? 'Invalid generated module');

    files.set(file, padded.output);
  }

  if (existsSync(output)) {
    for (const stale of readdirSync(output, { recursive: true, encoding: 'utf8' })) {
      if (stale.endsWith('.ts') && !files.has(stale)) {
        unlinkSync(join(output, stale));
      }
    }
  }

  for (const [file, content] of files) {
    const path = join(output, file);

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}
