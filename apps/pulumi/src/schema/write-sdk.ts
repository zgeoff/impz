import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import * as z from 'zod';
import { RESOURCE_NAMES } from './build-schema';
import { buildSdkIndex } from './build-sdk-index';

// Generates the TypeScript SDK from schema.json into sdk/, with `pulumi package gen-sdk`. The
// generated index.ts and config/ are for CommonJS and fail under Bun, so an ES module index
// replaces them. Run it through `bun run gen`.
const packageDir = new URL('../../', import.meta.url).pathname;

const sdkDir = join(packageDir, 'sdk');

const workDir = await mkdtemp(join(tmpdir(), 'impz-sdk-'));

try {
  await $`pulumi package gen-sdk ${join(packageDir, 'schema.json')} --language nodejs --out ${workDir}`.quiet();

  await rm(sdkDir, { recursive: true, force: true });
  await $`cp -r ${join(workDir, 'nodejs')} ${sdkDir}`;

  for (const junk of ['README.md', '.gitattributes', '.gitignore', 'tsconfig.json', 'config']) {
    await rm(join(sdkDir, junk), { recursive: true, force: true });
  }

  await writeManifest(join(sdkDir, 'package.json'));

  await Bun.write(join(sdkDir, 'index.ts'), buildSdkIndex(RESOURCE_NAMES));
} finally {
  await rm(workDir, { recursive: true, force: true });
}

// The generator adds a build script and caret ranges for TypeScript and Node's types, which Bun
// has no use for. The SDK ships as source, so only the dependency from the schema stays.
async function writeManifest(path: string): Promise<void> {
  const text: unknown = await Bun.file(path).json();

  const manifest = z.record(z.string(), z.unknown()).parse(text);

  delete manifest['scripts'];
  delete manifest['devDependencies'];

  await Bun.write(path, `${JSON.stringify(manifest, null, 4)}\n`);
}
