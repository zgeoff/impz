import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { checkImages, removeAlias } from './check-images';

function setupTest() {
  const saved = new Database(':memory:');
  const current = new Database(':memory:');

  onTestFinished(() => {
    saved.close();
    current.close();
  });

  for (const db of [saved, current]) {
    db.run(`
      CREATE TABLE imps(id);
      CREATE TABLE artifacts(id, kind);
      INSERT INTO imps VALUES ('reed');
      INSERT INTO artifacts VALUES ('fern', 'image');
    `);
  }

  saved.run(`
    CREATE TABLE artifact_tags(scope, name, artifact_id, alias_of);
    CREATE TABLE artifact_holders(artifact_id, holder);
    INSERT INTO artifact_tags VALUES
      ('images', 'web', 'fern', NULL), ('images', 'stable', 'fern', 'web'),
      ('images', 'canary', 'fern', 'web');
    INSERT INTO artifact_holders VALUES
      ('fern', 'pin:owner'), ('fern', 'imp:reed'), ('fern', 'imp:reed:disk');
  `);

  current.run(`
    CREATE TABLE file_holds(artifact_id, holder, label);
    CREATE TABLE image_names(name);
    CREATE TABLE image_aliases(alias, name);
    CREATE TABLE image_file_metadata(files_id);
    INSERT INTO file_holds VALUES
      ('fern', 'images', 'web'), ('fern', 'pin:owner', NULL), ('fern', 'imp:reed', NULL),
      ('fern', 'imp:reed:disk', NULL);
    INSERT INTO image_names VALUES ('web');
    INSERT INTO image_aliases VALUES ('stable', 'web'), ('canary', 'web');
    INSERT INTO image_file_metadata VALUES ('fern');
  `);

  return { saved, current };
}

test('it accepts an upgraded host that kept every fact of its images', () => {
  const ctx = setupTest();

  expect(() => {
    checkImages(ctx.saved, ctx.current);
  }).not.toThrow();
});

test('it accepts a host that went back to its saved database', () => {
  const ctx = setupTest();

  expect(() => {
    checkImages(ctx.saved, ctx.saved);
  }).not.toThrow();
});

test.each(['saved', 'current'] as const)('it removes an alias from the %s database', (host) => {
  const before = setupTest();
  const ctx = setupTest();
  const isRemoved = removeAlias(ctx[host], 'stable');

  expect(isRemoved).toBeTrue();

  expect(() => {
    checkImages(before[host], ctx[host]);
  }).toThrowWithMessage(Error, 'Lost alias stable of web');
});

test('it accepts the lost holds of an imp that is gone', () => {
  const ctx = setupTest();

  ctx.current.run("DELETE FROM imps; DELETE FROM file_holds WHERE holder LIKE 'imp:reed%'");

  expect(() => {
    checkImages(ctx.saved, ctx.current);
  }).not.toThrow();
});

test.each([
  { change: "DELETE FROM file_holds WHERE label = 'web'", lost: 'Lost name web of fern' },
  {
    change: "UPDATE file_holds SET artifact_id = 'moss' WHERE label = 'web'",
    lost: 'Lost name web of fern',
  },
  { change: 'DELETE FROM image_names', lost: 'Lost name web of fern' },
  { change: 'DELETE FROM image_file_metadata', lost: 'Lost name web of fern' },
  { change: "DELETE FROM image_aliases WHERE alias = 'stable'", lost: 'Lost alias stable of web' },
  {
    change: "DELETE FROM file_holds WHERE holder = 'pin:owner'",
    lost: 'Lost hold pin:owner on fern',
  },
  {
    change: "DELETE FROM file_holds WHERE holder = 'imp:reed'",
    lost: 'Lost hold imp:reed on fern',
  },
  {
    change: "DELETE FROM file_holds WHERE holder = 'imp:reed:disk'",
    lost: 'Lost hold imp:reed:disk on fern',
  },
])('it names what the host lost after $change', (row) => {
  const ctx = setupTest();

  ctx.current.run(row.change);

  expect(() => {
    checkImages(ctx.saved, ctx.current);
  }).toThrow(row.lost);
});
