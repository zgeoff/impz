import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readOptionalText } from '@zgeoff/std';
import invariant from 'tiny-invariant';

export async function writeGeneratedFile(
  path: string,
  content: string | null,
  mode: 'write' | 'check',
): Promise<void> {
  if (mode === 'check') {
    const current = await readOptionalText(path);

    invariant(
      (current ?? null) === content,
      `Stale generated file: ${path}. Run bun run gen:parts.`,
    );

    return;
  }

  if (content === null) {
    rmSync(path, { force: true });

    return;
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
