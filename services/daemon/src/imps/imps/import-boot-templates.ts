import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { TemplateMetaSchema } from '../../core/life/templates/template-meta';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildTemplatesDir } from '../../vm/storage/build-imp-paths';
import { buildLegacyTemplateKey } from '../../vm/storage/build-legacy-template-key';
import { LEGACY_TEMPLATE_FILES, TEMPLATE_PLACEHOLDER_NAME } from '../../vm/storage/constants';

interface ImportDeps {
  readonly db: ImpDatabase;
  readonly dataDir: string;
}

// Makes each template folder that an older impd left a tagged `boot-template` artifact in place. A
// folder with no whole `meta.json` goes. A dot-named work folder is left to the template store.
export async function importBootTemplates(deps: Readonly<ImportDeps>): Promise<void> {
  const root = buildTemplatesDir(deps.dataDir);

  if (!existsSync(root)) {
    return;
  }

  for (const key of readdirSync(root).toSorted()) {
    if (key.startsWith('.') || key === TEMPLATE_PLACEHOLDER_NAME) {
      continue;
    }

    const directory = join(root, key);
    const storageKey = buildLegacyTemplateKey(key);

    const imported = await deps.db
      .selectFrom('artifacts')
      .select('id')
      .where('storage_key', '=', storageKey)
      .executeTakeFirst();

    if (imported !== undefined) {
      continue;
    }

    const meta = readWholeMeta(directory);

    if (meta === null) {
      for (const name of LEGACY_TEMPLATE_FILES) {
        rmSync(join(directory, name), { force: true });
      }

      rmSync(directory, { recursive: true, force: true });
      continue;
    }

    await writeLegacyTemplate(deps.db, key, directory, meta);

    getImpdLogger('boot').info('imported boot template {key} where it lies', {
      key: key.slice(0, 12),
    });
  }
}

function readWholeMeta(directory: string): unknown {
  try {
    const meta: unknown = JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8'));

    TemplateMetaSchema.parse(meta);

    return existsSync(join(directory, 'vmstate')) && existsSync(join(directory, 'mem'))
      ? meta
      : null;
  } catch {
    return null;
  }
}

async function writeLegacyTemplate(
  db: ImpDatabase,
  key: string,
  directory: string,
  meta: unknown,
): Promise<void> {
  const createdAt = Math.round(statSync(directory).mtimeMs);

  const sizeBytes =
    statSync(join(directory, 'vmstate')).blocks * 512 +
    statSync(join(directory, 'mem')).blocks * 512;

  const id = `bt-${Bun.randomUUIDv7('hex', createdAt)}`;

  await withImpTransaction(db, async (trx) => {
    await trx
      .insertInto('artifacts')
      .values({
        id,
        kind: 'boot-template',
        origin_imp_id: null,
        parent_id: null,
        storage_key: buildLegacyTemplateKey(key),
        digest: null,
        seal_error: null,
        source_digest: null,
        state: 'ready',
        parts: JSON.stringify(['vmstate', 'mem']),
        meta: JSON.stringify(meta),
        size_bytes: sizeBytes,
        created_at: createdAt,
        last_used_at: createdAt,
        seal_deferred: 1,
      })
      .execute();

    await trx
      .insertInto('artifact_tags')
      .values({
        scope: 'boot',
        name: key,
        artifact_id: id,
        alias_of: null,
        ref: null,
        created_at: null,
      })
      .execute();
  });
}
