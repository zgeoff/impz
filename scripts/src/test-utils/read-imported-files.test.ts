import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readImportedFiles } from './read-imported-files';

function setupTest() {
  const root = mkdtempSync(join(tmpdir(), 'imp-read-imported-files-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, 'src', 'lib'), { recursive: true });

  return { root };
}

test('it lists the entry and each file it imports, through any depth', () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.root, 'src', 'main.ts'),
    "import { a } from './lib/a';\nconsole.log(a);\n",
  );

  writeFileSync(
    join(ctx.root, 'src', 'lib', 'a.ts'),
    "import { b } from '../b';\nexport const a = b;\n",
  );

  writeFileSync(join(ctx.root, 'src', 'b.ts'), 'export const b = 1;\n');
  writeFileSync(join(ctx.root, 'src', 'unused.ts'), 'export const unused = 1;\n');

  expect(readImportedFiles(ctx.root, 'src/main.ts')).toStrictEqual([
    'src/b.ts',
    'src/lib/a.ts',
    'src/main.ts',
  ]);
});

test('it leaves out node and Bun built-ins', () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.root, 'src', 'main.ts'),
    "import { join } from 'node:path';\nimport { $ } from 'bun';\nconsole.log(join('a'), $);\n",
  );

  expect(readImportedFiles(ctx.root, 'src/main.ts')).toStrictEqual(['src/main.ts']);
});

test('it reads a file that imports itself once', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'src', 'main.ts'), "import './main';\n");

  expect(readImportedFiles(ctx.root, 'src/main.ts')).toStrictEqual(['src/main.ts']);
});
