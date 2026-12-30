import { runInContainer } from './instance';

interface ImpdScriptLocations {
  readonly sourceRoot: string;
  readonly databasePath: string;
}

// In the dev instance impd runs from the repo mounted at /src, so a script in its container can
// import impd's own modules.
const CONTAINER_LOCATIONS = {
  sourceRoot: '/src/services/daemon/src',
  databasePath: '/var/lib/imp/db/imp.sqlite',
} as const satisfies ImpdScriptLocations;

// A script for `bun -e` that opens impd's database and runs the body with it as `db`, and `load`
// as the import of one of impd's modules by its path under `services/daemon/src`. The body reads
// and writes stored state through those modules, never with SQL of its own.
export function buildImpdScript(
  body: string,
  locations: Readonly<ImpdScriptLocations> = CONTAINER_LOCATIONS,
): string {
  return [
    `const load = (path) => import(${JSON.stringify(`${locations.sourceRoot}/`)} + path);`,
    "const { openHostDatabase } = await load('impd/open-host-database');",
    `const db = await openHostDatabase(${JSON.stringify(locations.databasePath)}, Date.now);`,
    'try {',
    body,
    '} finally {',
    '  await db.destroy();',
    '}',
  ].join('\n');
}

export async function runImpdScript(body: string): Promise<string> {
  const result = await runInContainer(['bun', '-e', buildImpdScript(body)]);

  if (result.exitCode !== 0) {
    throw new Error(`a script in impd's container failed: ${result.stderr}`);
  }

  return result.stdout;
}
