import { existsSync, readFileSync } from 'node:fs';
import { $ } from 'bun';
import { countImpInserts } from './count-imp-inserts';
import { hasImpDiskUpdate } from './has-imp-disk-update';
import { hasServicePortUpdate } from './has-service-port-update';

const ROOT = 'services/daemon/src/';

function isUnder(file: string, path: string): boolean {
  return path.endsWith('/') ? file.startsWith(ROOT + path) : file === ROOT + path;
}

function collectFailures(file: string, source: string): string[] {
  const failures: string[] = [];

  if (!isUnder(file, 'core/state/write-imp-fact.ts') && hasImpDiskUpdate(file, source)) {
    failures.push(
      `${file}: write imp disk status through writeImpFact. For other Kysely updates, pass a fresh object with only allowed keys.`,
    );
  }

  if (
    !isUnder(file, 'test-utils/') &&
    !isUnder(file, 'features/guest-services/') &&
    !isUnder(file, 'core/write-imp/create-imp-writer.ts') &&
    hasServicePortUpdate(file, source)
  ) {
    failures.push(`${file}: change service ports through the guest-services owner.`);
  }

  if (countImpInserts(file, source) > (isUnder(file, 'core/rows/list-imps.ts') ? 1 : 0)) {
    failures.push(`${file}: make an imp through the one create, which holds the one insert.`);
  }

  return failures;
}

async function main(): Promise<void> {
  const listed = await $`git ls-files -z --cached --others --exclude-standard -- ${ROOT}`.text();

  const files = listed
    .split('\0')
    .filter(
      (file) =>
        file.endsWith('.ts') &&
        !file.endsWith('.test.ts') &&
        !isUnder(file, 'platform/db/migrations/') &&
        existsSync(file),
    );

  for (const failure of files.flatMap((file) =>
    collectFailures(file, readFileSync(file, 'utf8')),
  )) {
    console.error(failure);

    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
