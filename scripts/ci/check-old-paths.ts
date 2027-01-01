import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { $ } from 'bun';
import { Visitor, parseSync } from 'oxc-parser';
import * as z from 'zod';
import { countImpInserts } from './count-imp-inserts';
import { hasImpDiskUpdate } from './has-imp-disk-update';
import { hasServicePortUpdate } from './has-service-port-update';

const ROOT = 'services/daemon/src/';
const MANIFEST = 'services/daemon/package.json';
const ManifestSchema = z.object({ exports: z.record(z.string(), z.string()) });
const StepSchema = z.int().min(0).max(18);

const PolicySchema = z.object({
  completedStep: StepSchema,
  retiredPaths: z.array(z.string()),
  oldPaths: z.record(z.string(), StepSchema),
});

const ConfigSchema = z.object({ settings: z.object({ impd: PolicySchema }).optional() });

type Policy = z.infer<typeof PolicySchema>;

function parsePolicy(text: string): Policy | undefined {
  return ConfigSchema.parse(Bun.JSONC.parse(text)).settings?.impd;
}

function isUnder(file: string, path: string): boolean {
  return path.endsWith('/') ? file.startsWith(ROOT + path) : file === ROOT + path;
}

function collectPolicyFailures(
  previous: Policy,
  current: Policy,
  before: Set<string>,
  files: string[],
): string[] {
  const failures: string[] = [];

  const isEmptied = (path: string): boolean =>
    [...before].some((file) => isUnder(file, path)) && !files.some((file) => isUnder(file, path));

  if (current.completedStep < previous.completedStep) {
    failures.push('Do not lower the last completed step.');
  }

  for (const [path, step] of Object.entries(current.oldPaths)) {
    const deadline = previous.oldPaths[path];

    if (deadline === undefined || step > deadline) {
      failures.push(`Do not add or postpone the old path ${path}.`);
    }

    if (step <= current.completedStep || !files.some((file) => isUnder(file, path))) {
      failures.push(`Remove the old path ${path} by the end of step ${step}.`);
    }
  }

  for (const path of current.retiredPaths) {
    const isKnown = previous.retiredPaths.includes(path) || Object.hasOwn(previous.oldPaths, path);

    if (!isKnown && !isEmptied(path)) {
      failures.push(`Retire ${path} in the change that deletes its last file.`);
    }
  }

  for (const path of [...Object.keys(previous.oldPaths), ...previous.retiredPaths]) {
    if (Object.hasOwn(current.oldPaths, path)) {
      continue;
    }

    if (Object.hasOwn(previous.oldPaths, path) && files.some((file) => isUnder(file, path))) {
      failures.push(`Delete the files under ${path} before removing its row.`);
    } else if (!current.retiredPaths.includes(path)) {
      failures.push(`Keep ${path} in retiredPaths.`);
    }
  }

  return failures;
}

function collectExports(text: string, files: Set<string>): Map<string, string> {
  const entries = ManifestSchema.parse(JSON.parse(text)).exports;

  const targets = new Map<string, string>();

  for (const [key, value] of Object.entries(entries)) {
    const name = `@impz/daemon${key.slice(1)}`;
    const path = join(dirname(MANIFEST), value);
    const star = path.indexOf('*');

    if (star === -1) {
      targets.set(name, path);
      continue;
    }

    const prefix = path.slice(0, star);
    const suffix = path.slice(star + 1);

    for (const file of files) {
      if (file.startsWith(prefix) && file.endsWith(suffix)) {
        const specifier = name.replace('*', file.slice(prefix.length, file.length - suffix.length));

        if (!targets.has(specifier)) {
          targets.set(specifier, file);
        }
      }
    }
  }

  return targets;
}

function collectTargets(
  file: string,
  source: string,
  files: Set<string>,
  packageExports: Map<string, string>,
): Map<string, 'type' | 'value'> {
  const targets = new Map<string, 'type' | 'value'>();

  const addTarget = (specifier: string, kind: 'type' | 'value' = 'value'): void => {
    const path = specifier.startsWith('.')
      ? join(dirname(file), specifier)
      : packageExports.get(specifier);

    if (path === undefined) {
      return;
    }

    const stem = path.replace(/\.[cm]?[jt]sx?$/u, '');

    const target = [
      path,
      ...['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs'].flatMap((extension) => [
        `${stem}.${extension}`,
        `${path}/index.${extension}`,
      ]),
    ].find((name) => files.has(name));

    if (target !== undefined && targets.get(target) !== 'value') {
      targets.set(target, kind);
    }
  };

  const visitor = new Visitor({
    ImportDeclaration(node) {
      const types =
        node.specifiers.length > 0 &&
        node.specifiers.every(
          (item) => item.type === 'ImportSpecifier' && item.importKind === 'type',
        );

      const kind = types ? 'type' : node.importKind;

      addTarget(node.source.value, kind);
    },
    ExportNamedDeclaration(node) {
      if (node.source !== null) {
        const types =
          node.specifiers.length > 0 && node.specifiers.every((item) => item.exportKind === 'type');

        const kind = types ? 'type' : node.exportKind;

        addTarget(node.source.value, kind);
      }
    },
    ExportAllDeclaration(node) {
      addTarget(node.source.value, node.exportKind);
    },
    TSImportType(node) {
      addTarget(node.source.value, 'type');
    },
    TSImportEqualsDeclaration(node) {
      if (node.moduleReference.type === 'TSExternalModuleReference') {
        addTarget(node.moduleReference.expression.value, node.importKind);
      }
    },
    CallExpression(node) {
      const [first] = node.arguments;
      const callee = node.callee;

      const isRequire =
        (callee.type === 'Identifier' && callee.name === 'require') ||
        (callee.type === 'MemberExpression' &&
          callee.object.type === 'MetaProperty' &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'require');

      if (isRequire && first?.type === 'Literal' && typeof first.value === 'string') {
        addTarget(first.value);
      }

      if (isRequire && first?.type === 'TemplateLiteral' && first.expressions.length === 0) {
        addTarget(first.quasis[0]?.value.cooked ?? '');
      }
    },
    ImportExpression(node) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        addTarget(node.source.value);
      }

      if (node.source.type === 'TemplateLiteral' && node.source.expressions.length === 0) {
        addTarget(node.source.quasis[0]?.value.cooked ?? '');
      }
    },
  });

  visitor.visit(parseSync(file, source).program);

  return targets;
}

async function main(): Promise<void> {
  let revision = process.argv.at(2);

  revision ??= await $`git merge-base HEAD main`.text();

  const base = revision.trim();

  const [config, manifest, tree, diff, untracked] = await Promise.all([
    $`git show ${base}:.oxlintrc.json`.text(),
    $`git show ${base}:${MANIFEST}`.text(),
    $`git ls-tree -r -z --name-only ${base}`.text(),
    $`git diff --no-renames --name-only -z ${base}`.text(),
    $`git ls-files -z --others --exclude-standard`.text(),
  ]);

  const current = PolicySchema.parse(parsePolicy(readFileSync('.oxlintrc.json', 'utf8')));
  const previous = parsePolicy(config) ?? current;

  const before = new Set(tree.split('\0').filter(Boolean));

  const changed = (diff + untracked).split('\0').filter(Boolean);

  const files = new Set(before);

  for (const file of changed) {
    if (existsSync(file)) {
      files.add(file);
    } else {
      files.delete(file);
    }
  }

  const daemon = [...files].filter((file) => file.startsWith(ROOT));
  const failures = collectPolicyFailures(previous, current, before, daemon);
  const paths = [...Object.keys(previous.oldPaths), ...previous.retiredPaths];
  const oldExports = collectExports(manifest, before);
  const currentExports = collectExports(readFileSync(MANIFEST, 'utf8'), files);

  for (const file of daemon) {
    if (
      file.endsWith('.ts') &&
      !file.endsWith('.test.ts') &&
      !isUnder(file, 'platform/db/migrations/') &&
      !isUnder(file, 'core/state/write-imp-fact.ts') &&
      hasImpDiskUpdate(file, readFileSync(file, 'utf8'))
    ) {
      failures.push(
        `${file}: write imp disk status through writeImpFact. For other Kysely updates, pass a fresh object with only allowed keys.`,
      );
    }
  }

  for (const file of daemon) {
    if (
      file.endsWith('.ts') &&
      !file.endsWith('.test.ts') &&
      !isUnder(file, 'platform/db/migrations/') &&
      !isUnder(file, 'test-utils/') &&
      !isUnder(file, 'features/guest-services/') &&
      file !== `${ROOT}core/write-imp/create-imp-writer.ts` &&
      hasServicePortUpdate(file, readFileSync(file, 'utf8'))
    ) {
      failures.push(`${file}: change service ports through the guest-services owner.`);
    }
  }

  for (const file of daemon) {
    if (
      !file.endsWith('.ts') ||
      file.endsWith('.test.ts') ||
      isUnder(file, 'platform/db/migrations/')
    ) {
      continue;
    }

    const inserts = countImpInserts(file, readFileSync(file, 'utf8'));

    if (inserts > (isUnder(file, 'platform/db/list-imps.ts') ? 1 : 0)) {
      failures.push(`${file}: make an imp through the one create, which holds the one insert.`);
    }
  }

  for (const [name, target] of currentExports) {
    if (
      changed.includes(MANIFEST) &&
      oldExports.get(name) !== target &&
      paths.some((path) => isUnder(target, path))
    ) {
      failures.push(`${MANIFEST}: move ${target} before exporting it as ${name}.`);
    }
  }

  for (const file of changed) {
    if (!files.has(file)) {
      continue;
    }

    if (!before.has(file) && paths.some((path) => isUnder(file, path))) {
      failures.push(`${file}: put new code outside the old folders.`);
    }

    if (!/\.[cm]?[jt]sx?$/u.test(file)) {
      continue;
    }

    const source = before.has(file) ? await $`git show ${base}:${file}`.text() : '';
    const existing = collectTargets(file, source, before, oldExports);
    const targets = collectTargets(file, readFileSync(file, 'utf8'), files, currentExports);

    for (const [target, kind] of targets) {
      const prior = existing.get(target);

      if (prior !== 'value' && prior !== kind && paths.some((path) => isUnder(target, path))) {
        failures.push(`${file}: move ${target} before importing it.`);
      }
    }
  }

  for (const failure of failures) {
    console.error(failure);

    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
