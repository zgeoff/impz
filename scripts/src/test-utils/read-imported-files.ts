import { readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';

// Every file under the root that the entry reaches through its imports, the entry included, as
// paths from the root in sorted order. A package import resolves through the package's exports.
export function readImportedFiles(root: string, entry: string): string[] {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  const seen = new Set<string>();

  const pending = [`${root}/${entry}`];

  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) {
      continue;
    }

    seen.add(file);

    for (const found of transpiler.scanImports(readFileSync(file, 'utf8'))) {
      if (found.path.startsWith('node:') || found.path === 'bun') {
        continue;
      }

      const resolved = Bun.resolveSync(found.path, dirname(file));

      if (resolved.startsWith(`${root}/`) && !resolved.includes('/node_modules/')) {
        pending.push(resolved);
      }
    }
  }

  return [...seen].map((file) => relative(root, file)).toSorted();
}
