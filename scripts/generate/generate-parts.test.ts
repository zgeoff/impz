import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateParts } from './generate-parts';

function setupTest() {
  const root = mkdtempSync(join(tmpdir(), 'imp-parts-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const output = join(root, 'output');

  const readGenerated = (directory = output) =>
    readdirSync(directory)
      .toSorted()
      .map((file) => [file, readFileSync(join(directory, file), 'utf8')]);

  return { source: join(root, 'src'), output, readGenerated };
}

test('it reproduces every committed registration input byte for byte in an empty folder', () => {
  const ctx = setupTest();
  const source = join(import.meta.dir, '../../services/daemon/src');

  generateParts(source, ctx.output);

  expect(ctx.readGenerated(join(source, 'impd/generated-parts'))).toStrictEqual(
    ctx.readGenerated(),
  );
});

test('it removes a retired folder from the inventory without reading the registration list', async () => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'services/costs/public.ts'), 'export {};\n');
  await Bun.write(join(ctx.source, 'features/alarms/public.ts'), 'export {};\n');

  generateParts(ctx.source, ctx.output);
  rmSync(join(ctx.source, 'features/alarms'), { recursive: true });
  generateParts(ctx.source, ctx.output);

  expect(ctx.readGenerated()).toStrictEqual([['folders.json', '{\n  "costs": "services"\n}\n']]);
});
