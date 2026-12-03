import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import { z } from 'zod';

// The script packs the real package into a temp folder, with no network and no publish.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-pack-pulumi-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    directory,
    runScript: () =>
      $`bash ${join(import.meta.dir, 'pack-pulumi.sh')}`
        .env({ ...process.env, IMP_NPM_DIR: directory })
        .nothrow()
        .quiet(),
    readEntry: (tarball: string, entry: string) => $`tar -xzOf ${tarball} ${entry}`.text(),
    listEntries: async (tarball: string) => {
      const listing = await $`tar -tzf ${tarball}`.text();

      return listing.trim().split('\n').toSorted();
    },
  };
}

test('it packs the SDK, its manifest and the README, and nothing of the plugin', async () => {
  const ctx = setupTest();

  const result = await ctx.runScript();

  const tarball = result.stdout.toString().trim();

  const entries = await ctx.listEntries(tarball);

  expect(result.exitCode).toBe(0);

  expect(entries).toIncludeAllMembers([
    'package/LICENSE',
    'package/README.md',
    'package/package.json',
    'package/sdk/index.ts',
    'package/sdk/package.json',
    'package/sdk/utilities.ts',
  ]);

  expect(entries).toSatisfyAll((entry: string) =>
    /^package\/(?:LICENSE|README\.md|package\.json|sdk\/)/v.test(entry),
  );
});

test('it writes the tarball to a relative output directory, and prints its real path', async () => {
  const ctx = setupTest();

  const result = await $`bash ${join(import.meta.dir, 'pack-pulumi.sh')}`
    .cwd(ctx.directory)
    .env({ ...process.env, IMP_NPM_DIR: 'out' })
    .nothrow()
    .quiet();

  const tarball = result.stdout.toString().trim();

  const isWritten = await Bun.file(tarball).exists();

  expect({ exitCode: result.exitCode, tarball }).toStrictEqual({
    exitCode: 0,
    tarball: expect.stringMatching(new RegExp(`^${ctx.directory}/out/impz-pulumi-.+\\.tgz$`, 'v')),
  });

  expect(isWritten).toBe(true);
});

test('it points the packed README at GitHub in place of paths into the repo', async () => {
  const ctx = setupTest();

  const result = await ctx.runScript();
  const readme = await ctx.readEntry(result.stdout.toString().trim(), 'package/README.md');

  expect(readme).toInclude('](https://github.com/zgeoff/impz/blob/main/docs/');
  expect(readme).not.toInclude('](../../');
});

test('it packs a manifest that an install resolves and that names the release plugin', async () => {
  const ctx = setupTest();

  const result = await ctx.runScript();

  const tarball = result.stdout.toString().trim();

  const manifestText = await ctx.readEntry(tarball, 'package/package.json');

  const manifest: unknown = JSON.parse(manifestText);
  const workspacePath = join(import.meta.dir, '../../package.json');
  const ownPath = join(import.meta.dir, '../../packages/pulumi/package.json');

  const workspaceText = await Bun.file(workspacePath).text();
  const ownText = await Bun.file(ownPath).text();

  const workspaceJSON: unknown = JSON.parse(workspaceText);
  const ownJSON: unknown = JSON.parse(ownText);
  const catalogSchema = z.record(z.string(), z.string());

  const workspace = z
    .object({ workspaces: z.object({ catalog: catalogSchema }) })
    .parse(workspaceJSON);

  const own = z
    .object({
      version: z.string(),
      description: z.string(),
      repository: z.object({ type: z.string(), url: z.string(), directory: z.string() }),
      engines: z.object({ bun: z.string() }),
    })
    .parse(ownJSON);

  expect(manifest).toStrictEqual({
    name: '@impz/pulumi',
    version: own.version,
    description: own.description,
    license: 'MIT',
    repository: own.repository,
    type: 'module',
    exports: { '.': './sdk/index.ts' },
    files: ['sdk', 'README.md', 'LICENSE'],
    dependencies: { '@pulumi/pulumi': workspace.workspaces.catalog['@pulumi/pulumi'] },
    engines: own.engines,
    pulumi: {
      resource: true,
      name: 'impz',
      version: own.version,
      server: 'github://api.github.com/zgeoff/impz',
    },
    publishConfig: { access: 'public' },
  });
});
