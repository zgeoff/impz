import { writeFileSync } from 'node:fs';
import { buildProtocolSchema } from '@impz/api';
import { buildJsonOutputSchema } from '@impz/cli/output-schema';
import { readOptionalText } from '@zgeoff/std';

export const PROTOCOL_SCHEMA_FILE = 'libs/api/protocol-schema.json';
export const JSON_OUTPUT_SCHEMA_FILE = 'apps/cli/json-output-schema.json';

export function renderProtocolSchema(): string {
  return `${JSON.stringify(buildProtocolSchema(), null, 2)}\n`;
}

export function renderJsonOutputSchema(): string {
  return `${JSON.stringify(buildJsonOutputSchema(), null, 2)}\n`;
}

export async function runSchemaRenderer(): Promise<void> {
  const isCheck = process.argv.includes('--check');

  const files = [
    { path: PROTOCOL_SCHEMA_FILE, source: 'libs/api', next: renderProtocolSchema() },
    { path: JSON_OUTPUT_SCHEMA_FILE, source: 'apps/cli', next: renderJsonOutputSchema() },
  ];

  for (const file of files) {
    const current = await readOptionalText(file.path);

    if (isCheck) {
      if (file.next !== current) {
        console.error(
          `render-protocol-schema: ${file.path} differs from ${file.source}; run bun run render:protocol`,
        );

        process.exit(1);
      }

      console.log(`render-protocol-schema: ${file.path} matches ${file.source}`);
      continue;
    }

    writeFileSync(file.path, file.next);

    console.log(
      `render-protocol-schema: ${file.next === current ? `nothing new in ${file.path}` : `wrote ${file.path}`}`,
    );
  }
}

if (import.meta.main) {
  await runSchemaRenderer();
}
