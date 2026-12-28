import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import invariant from 'tiny-invariant';

export function probeStartupValue(tree: string, root: string): boolean {
  const value = lstatSync(join(root, 'read-value.ts'), { throwIfNoEntry: false });

  if (!value) {
    return false;
  }

  invariant(tree === 'services', `Unexpected startup value: ${root}/read-value.ts`);
  invariant(value.isFile(), `Expected a file: ${root}/read-value.ts`);

  for (const file of ['public.ts', 'tables.json']) {
    invariant(
      !lstatSync(join(root, file), { throwIfNoEntry: false }),
      `Unexpected ${file} beside ${root}/read-value.ts`,
    );
  }

  return true;
}
