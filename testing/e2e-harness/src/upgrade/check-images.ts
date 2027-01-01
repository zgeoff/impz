import type { Database } from 'bun:sqlite';
import * as z from 'zod';

// Each name, alias, pin and hold of the saved images has to be in the current database. The holds of
// an imp, on its image or on the files its disk is a clone of, go with the imp.
export function checkImages(saved: Database, current: Database): void {
  const kept = new Set(readImageFacts(current));
  const imps = new Set(current.query('SELECT id FROM imps').values().flat());

  const lost = readImageFacts(saved).filter((fact) => {
    const impID = /^hold imp:(?<id>[^ :]+)/v.exec(fact)?.groups?.['id'];

    return !kept.has(fact) && (impID === undefined || imps.has(impID));
  });

  if (lost.length > 0) {
    throw new Error(`Lost ${lost.join(', ')}`);
  }
}

function readImageFacts(db: Database): string[] {
  // v9.0.0-rc.16 keeps a name and an alias as tags on the files, and an alias names the image's name.
  const query = hasImageRows(db)
    ? `SELECT 'name ' || name || ' of ' || files_id FROM image_names
       JOIN file_holds ON holder = 'images' AND label = name
       JOIN image_file_metadata ON files_id = artifact_id
       UNION ALL SELECT 'alias ' || alias || ' of ' || name FROM image_aliases
       UNION ALL SELECT 'hold ' || holder || ' on ' || artifact_id FROM file_holds
       JOIN artifacts ON artifacts.id = artifact_id
       WHERE label IS NULL AND kind IN ('image', 'template')`
    : `SELECT 'name ' || name || ' of ' || artifact_id FROM artifact_tags
       WHERE scope = 'images' AND alias_of IS NULL
       UNION ALL SELECT 'alias ' || name || ' of ' || alias_of FROM artifact_tags
       WHERE scope = 'images' AND alias_of IS NOT NULL
       UNION ALL SELECT 'hold ' || holder || ' on ' || artifact_id FROM artifact_holders
       JOIN artifacts ON artifacts.id = artifact_id WHERE kind IN ('image', 'template')`;

  const facts = db.query(query).values();

  return z
    .array(z.tuple([z.string()]))
    .parse(facts)
    .flat();
}

// Returns whether an alias with that name went.
export function removeAlias(db: Database, alias: string): boolean {
  const statement = hasImageRows(db)
    ? 'DELETE FROM image_aliases WHERE alias = ?'
    : "DELETE FROM artifact_tags WHERE scope = 'images' AND name = ?";

  return db.query(statement).run(alias).changes === 1;
}

function hasImageRows(db: Database): boolean {
  return (
    db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'image_names'").get() !==
    null
  );
}
