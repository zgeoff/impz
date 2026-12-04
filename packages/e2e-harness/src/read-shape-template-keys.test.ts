import { expect, test } from 'bun:test';
import {
  buildTemplateScript,
  checkNoShapeTemplate,
  parseTemplateKeys,
} from './read-shape-template-keys';

test('#checkNoShapeTemplate passes when no template of the size is there', () => {
  expect(() => {
    checkNoShapeTemplate(288, []);
  }).not.toThrow();
});

test('#checkNoShapeTemplate throws, naming --keep, when a template of the size is there', () => {
  expect(() => {
    checkNoShapeTemplate(288, ['0e61ca281a1c9f']);
  }).toThrowWithMessage(
    Error,
    'a boot template of 288 MiB is already there (0e61ca281a1c9f); a run with --keep leaves one, so remove it first',
  );
});

test('#parseTemplateKeys reads a key from each line of the listing', () => {
  const listing = ['0e61ca281a1c9f', '7a2b44c0d1e3aa', ''].join('\n');

  expect(parseTemplateKeys(listing)).toStrictEqual(['0e61ca281a1c9f', '7a2b44c0d1e3aa']);
});

test('#parseTemplateKeys reads no keys from empty output', () => {
  expect(parseTemplateKeys('')).toStrictEqual([]);
});

test('#buildTemplateScript names the size and, to remove, deletes the tags it lists', () => {
  expect(buildTemplateScript(304, 'DELETE')).toMatchInlineSnapshot(`
    "const { Database } = require('bun:sqlite');
    const db = new Database('/var/lib/imp/db/imp.sqlite');
    db.exec('PRAGMA busy_timeout = 10000');
    const names = db.query("SELECT t.name AS name FROM artifact_tags t JOIN artifacts a ON a.id = t.artifact_id WHERE t.scope = 'boot' AND json_extract(a.meta, '$.memoryMib') = 304").all().map((row) => row.name);
    for (const name of names) db.query("DELETE FROM artifact_tags WHERE scope = 'boot' AND name = ?").run(name);
    console.log(names.join('\\n'));"
  `);
});
