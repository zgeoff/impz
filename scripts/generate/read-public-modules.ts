import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Visitor, parseSync } from 'oxc-parser';
import invariant from 'tiny-invariant';
import * as z from 'zod';

const API = join(import.meta.dir, '../../libs/api');
const manifestPath = join(API, 'package.json');

const manifest = z
  .object({ dependencies: z.record(z.string(), z.string()) })
  .parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

// The schemas of an event, of a restore and of a fork hold the joined imp schema, and the host's
// info schema holds the parts' flags, so the entry every part imports leaves these out.
const PUBLIC_ENTRIES = new Set([
  '@impz/api/public',
  '@impz/api/public/backup-status-schema',
  '@impz/api/public/fork-result-schema',
  '@impz/api/public/imp-event-schema',
  '@impz/api/public/imp-schema',
  '@impz/api/public/system-info-schema',
]);

const LIBRARIES = new Set(Object.keys(manifest.dependencies));

export function readPublicModules(root: string): ReadonlyMap<string, string> {
  const modules = new Map<string, string>();
  const pending = new Set(['public.ts']);

  const folder = realpathSync(root);

  for (const file of pending) {
    const path = join(folder, file);

    invariant(
      lstatSync(path).isFile() && realpathSync(path) === path,
      `Invalid public file: ${path}`,
    );

    const source = readFileSync(path, 'utf8');
    const parsed = parseSync(file, source);

    invariant(
      parsed.errors.length === 0 && parsed.module.importMetas.length === 0,
      `Invalid TypeScript in ${path}`,
    );

    const include = (specifier: string): void => {
      if (PUBLIC_ENTRIES.has(specifier)) {
        return;
      }

      if (LIBRARIES.has(specifier)) {
        Bun.resolveSync(specifier, API);

        return;
      }

      invariant(
        specifier.startsWith('./') || specifier.startsWith('../'),
        `Nonportable import ${specifier} in ${path}`,
      );

      const base = resolve(dirname(path), specifier);
      const options = base.endsWith('.ts') ? [base] : [`${base}.ts`, join(base, 'index.ts')];

      const target = options.find(
        (entry) => lstatSync(entry, { throwIfNoEntry: false })?.isFile() === true,
      );

      invariant(
        target !== undefined &&
          target.startsWith(folder + sep) &&
          Bun.resolveSync(specifier, dirname(path)) === target,
        `Unresolved or foreign import ${specifier} in ${path}`,
      );

      pending.add(relative(folder, target));
    };

    new Visitor({
      ImportDeclaration(node) {
        include(node.source.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source !== null) {
          include(node.source.value);
        }
      },
      ExportAllDeclaration(node) {
        include(node.source.value);
      },
      TSImportType(node) {
        include(node.source.value);
      },
      TSImportEqualsDeclaration() {
        throw new Error(`Use a static import in ${path}`);
      },
      ImportExpression() {
        throw new Error(`Dynamic import in ${path}`);
      },
      Identifier(node) {
        invariant(node.name !== 'require', `Dynamic require in ${path}`);

        invariant(
          node.name !== 'Bun' &&
            node.name !== 'process' &&
            node.name !== 'globalThis' &&
            node.name !== 'global',
          `Nonportable global in ${path}`,
        );
      },
    }).visit(parsed.program);

    modules.set(file, source);
  }

  return modules;
}
