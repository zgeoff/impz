import { join } from 'node:path';
import { $ } from 'bun';
import * as z from 'zod';

const DiagnosticSchema = z.object({ code: z.string(), message: z.string(), filename: z.string() });
const ReportSchema = z.object({ diagnostics: z.array(DiagnosticSchema) });

// Lints the checkout with its own .oxlintrc.json and returns each import that a zone of the config
// refuses, as `<file>: <zone>: <reason>`. With every boundary asked for, it returns the refusals of
// a package's path, of impd as a route's caller and of a part's names in platform too.
export async function readImportZoneFailures(
  checkout: string,
  repoRoot: string,
  includeEveryBoundary = false,
): Promise<string[]> {
  const oxlint = join(repoRoot, 'node_modules/.bin/oxlint');

  const result =
    await $`${oxlint} -c .oxlintrc.json -f json apps services libs adapters testing scripts`
      .cwd(checkout)
      .nothrow()
      .quiet();

  const report = ReportSchema.parse(JSON.parse(result.stdout.toString()));

  return report.diagnostics
    .filter(
      (diagnostic) =>
        diagnostic.code === 'zgeoff(import-zones)' ||
        (includeEveryBoundary &&
          (diagnostic.code.includes('no-restricted-imports') ||
            diagnostic.code.startsWith('impz('))),
    )
    .map((diagnostic) => `${diagnostic.filename}: ${diagnostic.message}`);
}
