import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { Visitor, parseSync } from 'oxc-parser';
import invariant from 'tiny-invariant';
import { probeStartupValue } from '../../generate/probe-startup-value';

export function readPublicCopies(source: string) {
  const sources = new Map<string, string>();
  const names = new Set<string>();

  for (const tree of ['services', 'features']) {
    const root = join(source, tree);

    if (!existsSync(root)) {
      continue;
    }

    for (const folder of readdirSync(root, { withFileTypes: true })) {
      const name = folder.name;

      invariant(folder.isDirectory(), `Expected a part folder: ${tree}/${name}`);
      invariant(!names.has(name), `Duplicate declaration in ${name}`);

      names.add(name);

      const base = join(root, name);
      const entry = join(base, 'public.ts');

      if (
        tree === 'features' &&
        ['backups', 'checkpoints', 'forks', 'moves', 'tailnet-names', 'templates'].includes(name) &&
        !existsSync(entry)
      ) {
        continue;
      }

      if (probeStartupValue(tree, base)) {
        continue;
      }

      readClosure(root, name, sources);
    }
  }

  return sources;
}

function readClosure(root: string, name: string, sources: Map<string, string>): void {
  const base = join(root, name);
  const entry = join(base, 'public.ts');

  const queue = new Set([entry]);

  for (const path of queue) {
    const value = readFileSync(path, 'utf8');
    const result = parseSync(path, value);
    const imports = result.module.staticImports.map((binding) => binding.moduleRequest.value);

    for (const statement of result.module.staticExports) {
      for (const binding of statement.entries) {
        if (binding.moduleRequest !== null) {
          imports.push(binding.moduleRequest.value);
        }
      }
    }

    new Visitor({
      TSImportType(node) {
        imports.push(node.source.value);
      },
    }).visit(result.program);

    for (const specifier of imports) {
      if (!specifier.startsWith('.')) {
        continue;
      }

      const file = Bun.resolveSync(specifier, dirname(path));

      invariant(!relative(base, file).startsWith('..'), `Foreign dependency of ${name}`);

      queue.add(file);
    }

    sources.set(relative(root, path), value);
  }
}
