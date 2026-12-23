import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

    // throws with the script's stderr when the script fails
    packTarball: async () => {
      const path = await $`bash ${join(import.meta.dir, 'pack-pulumi.sh')}`
        .env({ ...process.env, IMP_NPM_DIR: directory })
        .quiet()
        .text();

      return path.trim();
    },
    readEntry: (tarball: string, entry: string) => $`tar -xzOf ${tarball} ${entry}`.text(),

    // a project with the tarball unpacked as an installed copy, and @pulumi/pulumi linked from the
    // workspace's install, so no network is needed
    installTarball: async (tarball: string) => {
      const project = join(directory, 'project');
      const installed = join(project, 'node_modules/@impz/pulumi');

      mkdirSync(installed, { recursive: true });
      mkdirSync(join(project, 'node_modules/@pulumi'), { recursive: true });

      await $`tar -xzf ${tarball} -C ${installed} --strip-components=1`.quiet();

      symlinkSync(
        join(import.meta.dir, '../../apps/pulumi/node_modules/@pulumi/pulumi'),
        join(project, 'node_modules/@pulumi/pulumi'),
      );

      symlinkSync(
        join(import.meta.dir, '../../node_modules/@types'),
        join(project, 'node_modules/@types'),
      );

      return project;
    },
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
    'package/sdk/index.d.ts',
    'package/sdk/index.js',
    'package/sdk/package.json',
    'package/sdk/utilities.js',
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

test.each([
  ['a double quote', 'packed"files'],
  ['a backslash', String.raw`packed\files`],
])('it packs into an output directory whose name holds %s', async (_label, name) => {
  const ctx = setupTest();
  const special = join(ctx.directory, name);

  const result = await $`bash ${join(import.meta.dir, 'pack-pulumi.sh')}`
    .env({ ...process.env, IMP_NPM_DIR: special })
    .nothrow()
    .quiet();

  const tarball = result.stdout.toString().trim();

  const isWritten = await Bun.file(tarball).exists();

  expect({ exitCode: result.exitCode, isWritten }).toStrictEqual({ exitCode: 0, isWritten: true });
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
  const ownPath = join(import.meta.dir, '../../apps/pulumi/package.json');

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
    exports: { '.': { types: './sdk/index.d.ts', default: './sdk/index.js' } },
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

test('it packs only compiled JavaScript and declaration files', async () => {
  const ctx = setupTest();

  const result = await ctx.runScript();
  const entries = await ctx.listEntries(result.stdout.toString().trim());

  const sources = entries.filter((entry) => entry.endsWith('.ts') && !entry.endsWith('.d.ts'));

  expect({ sources, hasJs: entries.includes('package/sdk/index.js') }).toStrictEqual({
    sources: [],
    hasJs: true,
  });

  expect(entries).toContain('package/sdk/index.d.ts');
});

test('it packs an SDK that a strict consumer type-checks', async () => {
  const ctx = setupTest();

  const tarball = await ctx.packTarball();
  const project = await ctx.installTarball(tarball);

  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noImplicitOverride: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        skipLibCheck: false,
        noEmit: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
      },
      include: ['main.ts'],
    }),
  );

  writeFileSync(
    join(project, 'main.ts'),
    [
      "import { Secret, Token } from '@impz/pulumi';",
      'export type SecretClass = typeof Secret;',
      'export type TokenClass = typeof Token;',
      '',
    ].join('\n'),
  );

  const typeCheck =
    await $`${join(import.meta.dir, '../../node_modules/.bin/tsc')} -p tsconfig.json`
      .cwd(project)
      .nothrow()
      .quiet();

  expect({
    exitCode: typeCheck.exitCode,
    stdout: typeCheck.stdout.toString(),
  }).toStrictEqual({ exitCode: 0, stdout: '' });
});

test('it packs an SDK that a Bun program imports', async () => {
  const ctx = setupTest();

  const tarball = await ctx.packTarball();
  const project = await ctx.installTarball(tarball);

  const imported =
    await $`bun -e ${'import("@impz/pulumi").then(m => console.log(typeof m.Secret))'}`
      .cwd(project)
      .nothrow()
      .quiet();

  expect({
    exitCode: imported.exitCode,
    stdout: imported.stdout.toString(),
    stderr: imported.stderr.toString(),
  }).toStrictEqual({ exitCode: 0, stdout: 'function\n', stderr: '' });
});
