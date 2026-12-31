import type { Database } from 'bun:sqlite';
import * as z from 'zod';

// Each name, alias, pin and hold of the saved images has to be in the current database. The hold of
// an imp goes with the imp.
export function checkImages(saved: Database, current: Database): void {
  const kept = new Set(readImageFacts(current));
  const imps = new Set(current.query('SELECT id FROM imps').values().flat());

  const lost = readImageFacts(saved).filter((fact) => {
    const impID = /^hold imp:(?<id>[^ ]+) /v.exec(fact)?.groups?.['id'];

    return !kept.has(fact) && (impID === undefined || imps.has(impID));
  });

  if (lost.length > 0) {
    throw new Error(`Lost ${lost.join(', ')}`);
  }
}

function readImageFacts(db: Database): string[] {
  const hasRows =
    db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'image_names'").get() !==
    null;

  // The release keeps an alias as a tag that names the image's name.
  const aliases = hasRows
    ? "SELECT 'alias ' || alias || ' of ' || name FROM image_aliases"
    : `SELECT 'alias ' || name || ' of ' || alias_of FROM artifact_tags
       WHERE scope = 'images' AND alias_of IS NOT NULL`;

  const facts = db
    .query(`
      SELECT 'name ' || name || ' of ' || artifact_id FROM artifact_tags
      WHERE scope = 'images' AND alias_of IS NULL
      UNION ALL ${aliases}
      UNION ALL SELECT 'hold ' || holder || ' on ' || artifact_id FROM artifact_holders
      JOIN artifacts ON artifacts.id = artifact_id WHERE kind IN ('image', 'template')
    `)
    .values();

  return z
    .array(z.tuple([z.string()]))
    .parse(facts)
    .flat();
}
