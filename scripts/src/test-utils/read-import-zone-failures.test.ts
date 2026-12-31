import { expect, onTestFinished, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { readImportZoneFailures } from './read-import-zone-failures';

// a checkout that holds the repo's lint config, one file in the backend, and the files a test adds
function setupTest() {
  const repoRoot = join(import.meta.dir, '../../..');
  const checkout = mkdtempSync(join(tmpdir(), 'imp-import-zones-'));

  onTestFinished(() => {
    rmSync(checkout, { recursive: true, force: true });
  });

  // The lint plugin finds the checkout root by looking for .git.
  mkdirSync(join(checkout, '.git'));
  copyFileSync(join(repoRoot, '.oxlintrc.json'), join(checkout, '.oxlintrc.json'));
  symlinkSync(join(repoRoot, 'node_modules'), join(checkout, 'node_modules'));
  mkdirSync(join(checkout, 'scripts/ci'), { recursive: true });

  copyFileSync(
    join(repoRoot, 'scripts/ci/impz-lint.js'),
    join(checkout, 'scripts/ci/impz-lint.js'),
  );

  const writeSource = (path: string, text: string): void => {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  };

  writeSource(
    'services/daemon/src/vm/backends/firecracker/vm-runner.ts',
    'export const vmRunner = 1;\n',
  );

  writeSource('services/daemon/src/vm/runtime/vm-steps.ts', 'export const vmSteps = 1;\n');

  // the folders in a folder of the real daemon
  const listFolders = (path: string): string[] => {
    const entries = readdirSync(join(repoRoot, 'services/daemon/src', path), {
      withFileTypes: true,
    });

    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  };

  // Writes a file of its own for each import, and returns the paths of the files that import.
  const writeImports = (imports: readonly { from: string; target: string }[]): string[] =>
    imports.map((entry) => {
      const file = `probe-${entry.target.replaceAll('/', '-')}.ts`;
      const path = `services/daemon/src/${entry.from}/${file}`;
      const specifier = relative(entry.from, entry.target);

      writeSource(`services/daemon/src/${entry.target}.ts`, 'export const start = 2;\n');
      writeSource(path, `import { start } from '${specifier}';\nexport const probe = start;\n`);

      return path;
    });

  return {
    writeSource,
    writeFeatureImports: () => {
      const features = listFolders('features');

      return writeImports(
        features.flatMap((from) =>
          features
            .filter((feature) => feature !== from)
            .map((feature) => ({
              from: `features/${from}`,
              target: `features/${feature}/start`,
            })),
        ),
      );
    },

    // from each folder but the core, the drivers and the composition root that builds them
    writeImportsOutsideCore: (target: string) => {
      const outside = listFolders('.').filter(
        (folder) => !['core', 'drivers', 'impd', 'test-utils'].includes(folder),
      );

      return writeImports(
        outside.flatMap((folder) => {
          const inner = listFolders(folder);
          const folders = inner.length === 0 ? [folder] : inner.map((name) => `${folder}/${name}`);

          return folders.map((from) => ({ from, target }));
        }),
      );
    },
    collectAllowedImports: (imports: readonly string[], failures: readonly string[]) =>
      imports.filter((path) => !failures.some((failure) => failure.startsWith(`${path}: `))),
    loosenZones: (names: readonly string[]) => {
      const config = join(checkout, '.oxlintrc.json');
      const text = readFileSync(config, 'utf8');

      const loosened = names.reduce(
        (current, name) =>
          current.replace(
            new RegExp(String.raw`("name": "${name}",.*?"ignore": \[)`, 'su'),
            '$1"services/daemon/src/features/**",',
          ),
        text,
      );

      writeFileSync(config, loosened);
    },
    readFailures: () => readImportZoneFailures(checkout, repoRoot),
    readAllFailures: () => readImportZoneFailures(checkout, repoRoot, true),
  };
}

test('it fails an import of the firecracker backend from imps, and names VmRuntime', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/imps/imps/probeRunner.ts',
    "import { vmRunner } from '../../vm/backends/firecracker/vm-runner';\n\nexport const probeRunner = vmRunner;\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([
    expect.stringMatching(
      /^services\/daemon\/src\/imps\/imps\/probeRunner\.ts: daemon-vm-backends-sealed: .*run a VM through VmRuntime/v,
    ),
  ]);
});

test('it fails an import of the firecracker backend from the surface layer', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/surface/probeRunner.ts',
    "import { vmRunner } from '../vm/backends/firecracker/vm-runner';\n\nexport const probeRunner = vmRunner;\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([
    expect.stringMatching(
      /^services\/daemon\/src\/surface\/probeRunner\.ts: daemon-vm-backends-sealed/v,
    ),
  ]);
});

test('it fails an import of the firecracker backend from a top-level daemon file other than main', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/probeConfig.ts',
    "import { vmRunner } from './vm/backends/firecracker/vm-runner';\n\nexport const probeConfig = vmRunner;\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([
    expect.stringMatching(/^services\/daemon\/src\/probeConfig\.ts: daemon-vm-backends-sealed/v),
  ]);
});

test('it lets the composition root and the vm runtime import the firecracker backend', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/impd/probeRunner.ts',
    "import { vmRunner } from '../vm/backends/firecracker/vm-runner';\n\nexport const probeRunner = vmRunner;\n",
  );

  ctx.writeSource(
    'services/daemon/src/vm/runtime/probeRunner.ts',
    "import { vmRunner } from '../backends/firecracker/vm-runner';\n\nexport const probeRunner = vmRunner;\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([]);
});

test('it fails a read of the vm paths from imps, and names VmRuntime and dialAgent', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/vm/storage/vm-paths.ts',
    'export const buildVmPaths = (directory: string) => ({ vsockSocket: directory });\n',
  );

  ctx.writeSource(
    'services/daemon/src/imps/imps/probePaths.ts',
    "import { buildVmPaths } from '../../vm/storage/vm-paths';\n\nexport const probePaths = buildVmPaths('/data');\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([
    expect.stringMatching(
      /^services\/daemon\/src\/imps\/imps\/probePaths\.ts: daemon-vm-paths-sealed: .*VmRuntime and its guest agent through dialAgent/v,
    ),
  ]);
});

test('it lets the vm layer import the vm paths', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/vm/storage/vm-paths.ts',
    'export const buildVmPaths = (directory: string) => ({ vsockSocket: directory });\n',
  );

  ctx.writeSource(
    'services/daemon/src/vm/runtime/probePaths.ts',
    "import { buildVmPaths } from '../storage/vm-paths';\n\nexport const probePaths = buildVmPaths('/data');\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([]);
});

test('it fails a read of the vm paths from the harness of @impz/testing, and names dialAgent', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/vm/storage/vm-paths.ts',
    'export const buildVmPaths = (directory: string) => ({ vsockSocket: directory });\n',
  );

  ctx.writeSource(
    'testing/testing/src/stand-in/probePaths.ts',
    "import { buildVmPaths } from '../../../../services/daemon/src/vm/storage/vm-paths';\n\nexport const probePaths = buildVmPaths('/data');\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toContainEqual(
    expect.stringMatching(
      /^testing\/testing\/src\/stand-in\/probePaths\.ts: daemon-vm-paths-sealed: .*through dialAgent/v,
    ),
  );
});

test('it lets the stub VMM of @impz/testing import the vm paths', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/vm/storage/vm-paths.ts',
    'export const buildVmPaths = (directory: string) => ({ vsockSocket: directory });\n',
  );

  ctx.writeSource(
    'testing/testing/src/stand-in/vm/probePaths.ts',
    "import { buildVmPaths } from '../../../../../services/daemon/src/vm/storage/vm-paths';\n\nexport const probePaths = buildVmPaths('/data');\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).not.toContainEqual(expect.stringContaining('daemon-vm-paths-sealed'));
});

test('it fails an import of the vm steps from imps, and names the lifecycle operations', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/imps/imps/probeSteps.ts',
    "import { vmSteps } from '../../vm/runtime/vm-steps';\n\nexport const probeSteps = vmSteps;\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([
    expect.stringMatching(
      /^services\/daemon\/src\/imps\/imps\/probeSteps\.ts: daemon-vm-steps-sealed: .*boots, wakes, sleeps and stopVm/v,
    ),
  ]);
});

test.each([
  {
    file: 'services/daemon/src/imps/imps/probeSteps.ts',
    source:
      "import type { VmSteps } from '../../vm/runtime/vm-steps';\n\nexport type ProbeSteps = VmSteps;\n",
  },
  {
    file: 'services/daemon/src/imps/imps/probeSteps.test.ts',
    source:
      "import { vmSteps } from '../../vm/runtime/vm-steps';\n\nexport const probeSteps = vmSteps;\n",
  },
  {
    file: 'scripts/verify/probeSteps.ts',
    source:
      "import { vmSteps } from '../../services/daemon/src/vm/runtime/vm-steps';\n\nexport const probeSteps = vmSteps;\n",
  },
])('it fails an import of the vm steps from $file', async (row) => {
  const ctx = setupTest();

  ctx.writeSource(row.file, row.source);

  const failures = await ctx.readFailures();

  expect(failures).toContainEqual(expect.stringContaining(`${row.file}: daemon-vm-steps-sealed: `));
});

test('it lets vm/runtime import the vm steps', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/vm/runtime/probeSteps.ts',
    "import { vmSteps } from './vm-steps';\n\nexport const probeSteps = vmSteps;\n",
  );

  const failures = await ctx.readFailures();

  expect(failures).toStrictEqual([]);
});

test.each([
  [
    'features/bins/use.ts',
    'features/moves/move-header.ts',
    "import type { Item } from '../moves/move-header';",
    'daemon-part-dependencies',
  ],
  [
    'services/shelves/use.ts',
    'services/lights/start.ts',
    "export { start } from '../lights/start';",
    'daemon-part-imports',
  ],
  [
    'features/bins/use.test.ts',
    'services/lights/start.ts',
    "import '../../services/lights/start';",
    'daemon-part-dependencies',
  ],
  [
    'services/shelves/use.ts',
    'features/bins/start.ts',
    "import '../../features/bins/start';",
    'daemon-part-dependencies',
  ],
  [
    'features/bins/use.ts',
    'drivers/disk/disk.ts',
    "import '../../drivers/disk/disk';",
    'daemon-part-dependencies',
  ],
  [
    'features/bins/use.ts',
    'core/turns/create-turns.ts',
    "import '../../core/turns/create-turns';",
    'daemon-part-dependencies',
  ],
  [
    'features/bins/use.ts',
    'core/tables/open-table-core.ts',
    "import '../../core/tables/open-table-core';",
    'daemon-part-dependencies',
  ],
  [
    'features/bins/use.ts',
    'platform/db/create-image.ts',
    "import '@impz/daemon/host/platform/db/create-image';",
    'daemon-part-packages',
  ],
  [
    'core/tables/probe.test.ts',
    'features/bins/start.ts',
    "import '../../features/bins/start';",
    'daemon-part-imports',
  ],
  [
    'core/tables/probe.ts',
    'services/shelves/start.ts',
    "import '../../services/shelves/start';",
    'daemon-part-imports',
  ],
  [
    'impd/second-builder.ts',
    'features/bins/start.ts',
    "import '../features/bins/start';",
    'daemon-part-imports',
  ],
  [
    'impd/second-builder.ts',
    'services/shelves/start.ts',
    "import '../services/shelves/start';",
    'daemon-part-imports',
  ],
  [
    'imp-ops/moves/next.ts',
    'features/moves/new-file.ts',
    "import '../../features/moves/new-file';",
    'daemon-legacy-move-imports',
  ],
  [
    'features/moves/new-feature.ts',
    'platform/db/create-checked-grant.ts',
    "import '../../platform/db/create-checked-grant';",
    'daemon-part-dependencies',
  ],
  [
    'features/moves/public.ts',
    'platform/db/read-send-ticket.ts',
    "import type { Item } from '../../platform/db/read-send-ticket';",
    'daemon-part-dependencies',
  ],
  [
    'features/moves/move-header.ts',
    'features/moves/extra.ts',
    "import './extra';",
    'daemon-layer-move-readers',
  ],
  [
    'features/moves/read-send-index.ts',
    'imp-ops/moves/create-send-tickets.ts',
    "import '../../imp-ops/moves/create-send-tickets';",
    'daemon-layer-move-readers',
  ],
  [
    'features/checkpoints/next.ts',
    'features/moves/sets/create-artifact-sets.ts',
    "import '../../features/moves/sets/create-artifact-sets';",
    'daemon-move-sets-sealed',
  ],
  [
    'features/backups/next.test.ts',
    'features/moves/sets/to-sha256-digest.ts',
    "import '../../features/moves/sets/to-sha256-digest';",
    'daemon-move-sets-sealed',
  ],
  [
    'features/moves/read-send-index.ts',
    'features/moves/sets/create-fetch-publication.ts',
    "import './sets/create-fetch-publication';",
    'daemon-layer-move-readers',
  ],
  [
    'surface/create-app.test.ts',
    'features/backups/backup-config.ts',
    "import '../features/backups/backup-config';",
    'daemon-move-peer-test-imports',
  ],
  [
    'features/moves/sets/types.ts',
    'vm/storage/read-data-blocks.ts',
    "import '../../../vm/storage/read-data-blocks';",
    'daemon-layer-move-set-types',
  ],
  [
    'features/moves/claim-and-halt.ts',
    'core/files/artifacts/types.ts',
    "import type { Item } from '../../core/files/artifacts/types';",
    'daemon-layer-move-claims',
  ],
  [
    'vm/storage/next.ts',
    'features/moves/sets/to-sha256-digest.ts',
    "import '../../features/moves/sets/to-sha256-digest';",
    'daemon-part-imports',
  ],
  [
    'surface/moves/next.ts',
    'features/moves/sets/create-fetch-operation.ts',
    "import '../../features/moves/sets/create-fetch-operation';",
    'daemon-legacy-trust-imports',
  ],
  [
    'features/moves/sets/next.ts',
    'platform/db/list-imps.ts',
    "import '../../../platform/db/list-imps';",
    'daemon-layer-move-sets',
  ],
  [
    'features/moves/peers/next.ts',
    'features/moves/sets/create-artifact-sets.ts',
    "import '../sets/create-artifact-sets';",
    'daemon-layer-move-peers',
  ],
  [
    'features/bins/use.ts',
    'services/access/principal/decide.ts',
    "import '../../services/access/principal/decide';",
    'daemon-access-decision-owner',
  ],
  [
    'features/commands/use.ts',
    'services/access/principal/decide.ts',
    "import '../../services/access/principal/decide';",
    'daemon-access-decision-owner',
  ],
  [
    'features/dashboard/use.ts',
    'core/tables/types.ts',
    "import type { Item } from '../../core/tables/types';\nexport type Used = Item;",
    'daemon-dashboard-dependencies',
  ],
  [
    'features/mcp/use.ts',
    'core/tables/types.ts',
    "import type { Item } from '../../core/tables/types';\nexport type Used = Item;",
    'daemon-mcp-dependencies',
  ],
  [
    'features/mcp/use.ts',
    'features/leases/create-leases.ts',
    "import '../leases/create-leases';",
    'daemon-mcp-dependencies',
  ],
  [
    'surface/create-bin-routes.ts',
    'services/access/require-call-access.ts',
    "import '../services/access/require-call-access';",
    'daemon-access-internal-callers',
  ],
  [
    'services/programs/use.ts',
    'vm/agent-client/exec-stream.ts',
    "import { start } from '../../vm/agent-client/exec-stream';\nexport const used = start;",
    'daemon-programs-drivers',
  ],
  [
    'services/programs/use.ts',
    'platform/db/write-broker-session.ts',
    "import { start } from '../../platform/db/write-broker-session';\nexport const used = start;",
    'daemon-programs-drivers',
  ],
])('it rejects an import from %s of %s', async (from, target, source, rule) => {
  const ctx = setupTest();
  const importer = `services/daemon/src/${from}`;

  ctx.writeSource(
    `services/daemon/src/${target}`,
    'export interface Item {}\nexport const start = 2;\n',
  );

  ctx.writeSource(importer, source);

  const failures = await ctx.readAllFailures();

  expect(failures).toContainEqual(expect.stringContaining(`${importer}: ${rule}:`));
});

test.each([
  { file: 'surface/create-bin-routes.ts' },
  { file: 'surface/bins/create-bin-handler.ts' },
  { file: 'api/bins.ts' },
  { file: 'features/bins/bins-route.ts' },
  { file: 'features/bins/create-bin-routes.ts' },
])('it refuses impd itself as the caller of a write in $file', async (row) => {
  const ctx = setupTest();
  const file = `services/daemon/src/${row.file}`;

  ctx.writeSource(file, "export const ask = { by: 'impd' };\n");

  const failures = await ctx.readAllFailures();

  expect(failures).toStrictEqual([
    `${file}: Use the request caller’s access check for imp writes.`,
  ]);
});

test('it lets work of impd itself write as impd', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/features/bins/sweep-bins.ts',
    "export const ask = { by: 'impd' };\n",
  );

  const failures = await ctx.readAllFailures();

  expect(failures).toStrictEqual([]);
});

test('it allows local imports, shared contracts and both kinds of part in the builder', async () => {
  const ctx = setupTest();

  ctx.writeSource('services/daemon/src/core/tables/types.ts', 'export type Item = string;');

  ctx.writeSource(
    'services/daemon/src/features/bins/internal/cache.ts',
    'export const capacity = 3;',
  );

  ctx.writeSource(
    'services/daemon/src/features/bins/start.ts',
    "import './internal/cache';\nimport type { Item } from '../../core/tables/types';",
  );

  ctx.writeSource('services/daemon/src/services/shelves/start.ts', 'export const start = 3;');
  ctx.writeSource('services/daemon/src/services/daemon/public.ts', 'export {};');

  ctx.writeSource(
    'services/daemon/src/impd/create-parts.ts',
    "import '../features/bins/start';\nimport '../services/shelves/start';\nimport '../services/daemon/public';",
  );

  const failures = await ctx.readAllFailures();

  expect(failures).toStrictEqual([]);
});

test('it refuses an import of each feature from every other feature', async () => {
  const ctx = setupTest();
  const imports = ctx.writeFeatureImports();

  const failures = await ctx.readFailures();

  expect(ctx.collectAllowedImports(imports, failures)).toStrictEqual([]);
});

// a few features stay behind a zone of their own
test('it lets features import each other once the zones of the parts are loosened', async () => {
  const ctx = setupTest();

  ctx.loosenZones(['daemon-part-dependencies', 'daemon-part-imports']);

  const imports = ctx.writeFeatureImports();

  const failures = await ctx.readFailures();

  expect(ctx.collectAllowedImports(imports, failures)).not.toBeEmpty();
});

test.each([
  'drivers/disk/create-disk-driver',
  'core/files/create-files',
  'core/files/create-saved-files',
])('it refuses an import of %s from every folder outside the core', async (target) => {
  const ctx = setupTest();
  const imports = ctx.writeImportsOutsideCore(target);

  const failures = await ctx.readFailures();

  expect(ctx.collectAllowedImports(imports, failures)).toStrictEqual([]);
});

test('it still rejects relative imports into the daemon package', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'apps/cli/src/probe.ts',
    "import '../../../services/daemon/src/vm/runtime/vm-steps';",
  );

  const failures = await ctx.readAllFailures();

  expect(failures).toContainEqual(expect.stringContaining('package-by-name'));
});

test.each([
  {
    file: 'imps/imps/probe.ts',
    target: 'drivers/network/create-linux-network-driver',
    rule: 'daemon-drivers-sealed',
  },
  {
    file: 'drivers/network/probe.ts',
    target: 'platform/db/read-slot-lease',
    rule: 'daemon-network-driver',
  },
  { file: 'drivers/network/probe.ts', target: 'core/state/types', rule: 'daemon-network-driver' },
  {
    file: 'drivers/network/probe.ts',
    target: 'features/moves/move-header',
    rule: 'daemon-network-driver',
  },
  {
    file: 'core/drivers/network/probe.ts',
    target: 'drivers/network/create-linux-network-driver',
    rule: 'daemon-driver-contracts',
  },
  {
    file: 'imps/imps/probe.ts',
    target: 'drivers/host/create-linux-host-driver',
    rule: 'daemon-drivers-sealed',
  },
  {
    file: 'drivers/host/probe.ts',
    target: 'platform/db/read-slot-lease',
    rule: 'daemon-host-driver',
  },
  { file: 'drivers/host/probe.ts', target: 'core/state/types', rule: 'daemon-host-driver' },
  {
    file: 'drivers/host/probe.ts',
    target: 'features/moves/move-header',
    rule: 'daemon-host-driver',
  },
  {
    file: 'core/drivers/host/probe.ts',
    target: 'drivers/host/create-linux-host-driver',
    rule: 'daemon-driver-contracts',
  },
  {
    file: 'drivers/disk/probe.ts',
    target: 'platform/db/read-slot-lease',
    rule: 'daemon-disk-driver',
  },
  { file: 'drivers/disk/probe.ts', target: 'core/state/types', rule: 'daemon-disk-driver' },
  {
    file: 'drivers/disk/probe.ts',
    target: 'features/moves/move-header',
    rule: 'daemon-disk-driver',
  },
  {
    file: 'drivers/vm/probe.ts',
    target: 'platform/db/read-slot-lease',
    rule: 'daemon-vm-driver',
  },
  { file: 'drivers/vm/probe.ts', target: 'core/state/types', rule: 'daemon-vm-driver' },
  {
    file: 'drivers/vm/probe.ts',
    target: 'features/moves/move-header',
    rule: 'daemon-vm-driver',
  },
  {
    file: 'core/life/templates/probe.ts',
    target: 'vm/backends/firecracker/probe',
    rule: 'daemon-layer-core-templates',
  },
  {
    file: 'drivers/disk/probe.ts',
    target: 'platform/db/read-slot-lease',
    rule: 'daemon-disk-driver',
  },
  { file: 'drivers/disk/probe.ts', target: 'core/state/types', rule: 'daemon-disk-driver' },
  {
    file: 'drivers/disk/probe.ts',
    target: 'features/moves/move-header',
    rule: 'daemon-disk-driver',
  },
  { file: 'drivers/vm/probe.ts', target: 'platform/db/read-slot-lease', rule: 'daemon-vm-driver' },
  { file: 'drivers/vm/probe.ts', target: 'core/state/types', rule: 'daemon-vm-driver' },
  { file: 'drivers/vm/probe.ts', target: 'features/moves/move-header', rule: 'daemon-vm-driver' },
  {
    file: 'vm/runtime/probe.ts',
    target: 'core/life/templates/probe',
    rule: 'daemon-layer-vm',
  },
  {
    file: 'platform/db/probe.ts',
    target: 'services/access/check-access',
    rule: 'daemon-layer-platform',
  },
  {
    file: 'platform/db/probe.ts',
    target: 'core/definition/define-copy-part',
    rule: 'daemon-layer-platform',
  },
  { file: 'vm/runtime/probe.ts', target: 'core/state/write-imp-fact', rule: 'daemon-layer-vm' },
  { file: 'vm/runtime/probe.ts', target: 'features/moves/move-header', rule: 'daemon-layer-vm' },
  { file: 'vm/runtime/probe.ts', target: 'imps/imps/imp-context', rule: 'daemon-layer-vm' },
])('it refuses an import of $target from $file', async (row) => {
  const ctx = setupTest();
  const file = `services/daemon/src/${row.file}`;
  const prefix = row.file.startsWith('core/') ? '../../..' : '../..';

  ctx.writeSource(`services/daemon/src/${row.target}.ts`, 'export const device = 1;\n');

  ctx.writeSource(
    file,
    `import { device } from '${prefix}/${row.target}';\nexport const probe = device;\n`,
  );

  const failures = await ctx.readAllFailures();

  expect(failures).toContainEqual(expect.stringContaining(`${file}: ${row.rule}: `));
});

test.each([
  {
    title: 'a type of an imp',
    source: 'export interface ImpRule {\n  readonly isAwake: boolean;\n}\n',
    named: 'ImpRule',
  },
  {
    title: "a part's word in a constant",
    source: 'export const MAX_CHECKPOINTS = 3;\n',
    named: 'MAX_CHECKPOINTS',
  },
  {
    title: "a part's table in a query",
    source: "export const read = (db) => db.selectFrom('networks as wide');\n",
    named: 'the table networks',
  },
  {
    title: "a part's table in raw SQL",
    source: 'export const read = (sql) => sql`SELECT name FROM networks WHERE id = 3`;\n',
    named: 'the table networks',
  },
  {
    title: "a column type of a part's table",
    source: "import type { DB } from './db';\n\nexport type Row = DB['networks'];\n",
    named: 'the table networks',
  },
  {
    title: "a part's table among those of a query type",
    source:
      "import type { DB } from './db';\n\nexport type Rows = Pick<DB, 'kysely_migration' | 'networks'>;\n",
    named: 'the table networks',
  },
  {
    title: "a part's table in the text of a query",
    source: "export const read = (db) => db.query('select name from networks');\n",
    named: 'the table networks',
  },
  {
    title: 'a type of a guest whose name starts like its arch',
    source: 'export type GuestArchive = string;\n',
    named: 'GuestArchive',
  },
  {
    title: "a part's plural acronym",
    source: 'export type VMs = readonly string[];\n',
    named: 'VMs',
  },
  {
    title: 'a type of an imp whose name starts like the database',
    source: 'export type ImpTransactionRule = string;\n',
    named: 'ImpTransactionRule',
  },
])('it refuses $title in platform', async (row) => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/platform/db/db.ts',
    'export interface DB {\n  kysely_migration: string;\n  networks: string;\n}\n',
  );

  ctx.writeSource('services/daemon/src/platform/db/probe.ts', row.source);

  const failures = await ctx.readAllFailures();

  expect(failures).toStrictEqual([
    expect.stringContaining(
      `platform/db/probe.ts: platform knows nothing about imps or parts, and this names ${row.named}.`,
    ),
  ]);
});

test('it refuses a file in platform that is named after an imp', async () => {
  const ctx = setupTest();

  ctx.writeSource('services/daemon/src/platform/db/wake-imp.ts', 'export const limit = 3;\n');

  const failures = await ctx.readAllFailures();

  expect(failures).toStrictEqual([
    expect.stringContaining(
      'platform/db/wake-imp.ts: platform knows nothing about imps or parts, and this names db/wake-imp.ts.',
    ),
  ]);
});

test('it lets platform name the database, the tables of the migrator and the arch of the host', async () => {
  const ctx = setupTest();

  ctx.writeSource(
    'services/daemon/src/platform/db/db.ts',
    'export interface DB {\n  kysely_migration: string;\n  networks: string;\n}\n',
  );

  ctx.writeSource(
    'services/daemon/src/platform/db/probe.ts',
    "import type { ImpQueries } from './open-database';\n\nexport const read = (db: ImpQueries) => db.selectFrom('kysely_migration');\n\nexport const guestArch = Buffer.from('networks');\nexport const title = 'an answer from networks';\n",
  );

  const failures = await ctx.readAllFailures();

  expect(failures).toStrictEqual([]);
});

test('it lets only the composition root build a disk driver and keeps storage and database imports out of the contract', async () => {
  const ctx = setupTest();

  ctx.writeSource('services/daemon/src/platform/db/list-imps.ts', 'export const rows = 1;');

  ctx.writeSource(
    'services/daemon/src/vm/storage/storage-backend.ts',
    'export type Backend = string;',
  );

  ctx.writeSource(
    'services/daemon/src/drivers/disk/create-disk-driver.ts',
    "import { rows } from '../../platform/db/list-imps';\nexport const build = rows;",
  );

  ctx.writeSource(
    'services/daemon/src/core/drivers/disk/types.ts',
    "import type { Backend } from '../../../vm/storage/storage-backend';\nexport type Disk = Backend;",
  );

  ctx.writeSource(
    'services/daemon/src/impd/create-impd.ts',
    "import { build } from '../drivers/disk/create-disk-driver';\nexport const driver = build;",
  );

  ctx.writeSource(
    'services/daemon/src/probe-driver.ts',
    "import { build } from './drivers/disk/create-disk-driver';\nexport const driver = build;",
  );

  const failures = await ctx.readFailures();

  expect(failures.toSorted()).toStrictEqual([
    expect.stringContaining('core/drivers/disk/types.ts: daemon-driver-contracts:'),
    expect.stringContaining('drivers/disk/create-disk-driver.ts: daemon-disk-driver:'),
    expect.stringContaining('probe-driver.ts: daemon-drivers-sealed:'),
  ]);
});

test('it lets only the composition root build a VM driver and keeps backend and database imports outside their callers', async () => {
  const ctx = setupTest();

  ctx.writeSource('services/daemon/src/platform/db/list-imps.ts', 'export const rows = 1;');

  ctx.writeSource(
    'services/daemon/src/drivers/vm/create-vm-driver.ts',
    "import { rows } from '../../platform/db/list-imps';\nexport const build = rows;",
  );

  ctx.writeSource(
    'services/daemon/src/core/drivers/vm/types.ts',
    "import type { Backend } from '../../../vm/backends/firecracker/vm-runner';\nexport type Vm = Backend;",
  );

  ctx.writeSource(
    'services/daemon/src/impd/create-impd.ts',
    "import { build } from '../drivers/vm/create-vm-driver';\nexport const driver = build;",
  );

  ctx.writeSource(
    'services/daemon/src/probe-driver.ts',
    "import { build } from './drivers/vm/create-vm-driver';\nexport const driver = build;",
  );

  const failures = await ctx.readFailures();

  expect(failures.toSorted()).toStrictEqual([
    expect.stringContaining('core/drivers/vm/types.ts: daemon-driver-contracts:'),
    expect.stringContaining('core/drivers/vm/types.ts: daemon-vm-backends-sealed:'),
    expect.stringContaining('drivers/vm/create-vm-driver.ts: daemon-vm-driver:'),
    expect.stringContaining('probe-driver.ts: daemon-drivers-sealed:'),
  ]);
});
