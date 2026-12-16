import { expect, onTestFinished, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readImportZoneFailures } from './read-import-zone-failures';

// a checkout that holds the repo's lint config, one file in the backend, and the files a test adds
function setupTest() {
  const repoRoot = join(import.meta.dir, '../../..');
  const checkout = mkdtempSync(join(tmpdir(), 'imp-import-zones-'));

  onTestFinished(() => {
    rmSync(checkout, { recursive: true, force: true });
  });

  copyFileSync(join(repoRoot, '.oxlintrc.json'), join(checkout, '.oxlintrc.json'));
  symlinkSync(join(repoRoot, 'node_modules'), join(checkout, 'node_modules'));

  const writeSource = (path: string, text: string): void => {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  };

  writeSource(
    'services/daemon/src/vm/backends/firecracker/vm-runner.ts',
    'export const vmRunner = 1;\n',
  );

  writeSource('services/daemon/src/vm/runtime/vm-steps.ts', 'export const vmSteps = 1;\n');

  return { writeSource, readFailures: () => readImportZoneFailures(checkout, repoRoot) };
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
      /^services\/daemon\/src\/imps\/imps\/probeSteps\.ts: daemon-vm-steps-sealed: .*bootVm, wakeVm, sleepVm and stopVm/v,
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

  expect(failures).toStrictEqual([
    expect.stringContaining(`${row.file}: daemon-vm-steps-sealed: `),
  ]);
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
