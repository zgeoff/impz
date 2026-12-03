import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PulumiRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PulumiProject {
  // runs `pulumi <args>` in the project; the environment adds to the project's own
  readonly run: (
    args: readonly string[],
    env?: Readonly<Record<string, string>>,
  ) => Promise<PulumiRun>;
  readonly writeProgram: (source: string) => Promise<void>;
  readonly remove: () => Promise<void>;
}

const PACKAGE_DIR = fileURLToPath(new URL('../../', import.meta.url));

// A Pulumi project on a file backend in a temporary folder, with a stack named dev and a Bun
// program that imports @impz/pulumi. The engine runs the provider from this checkout, and its
// environment holds no IMP_URL or IMP_TOKEN unless a run adds them.
export async function startPulumiProject(program: string): Promise<PulumiProject> {
  const root = await mkdtemp(join(tmpdir(), 'impz-pulumi-'));

  const projectDir = join(root, 'program');

  const baseEnv = {
    ...process.env,
    PULUMI_HOME: join(root, 'home'),
    PULUMI_BACKEND_URL: `file://${join(root, 'state')}`,
    PULUMI_CONFIG_PASSPHRASE: 'dummy-passphrase',
    PULUMI_SKIP_UPDATE_CHECK: 'true',
    NO_COLOR: '1',
  };

  await mkdir(join(projectDir, 'node_modules', '@pulumi'), { recursive: true });
  await mkdir(join(projectDir, 'node_modules', '@impz'), { recursive: true });
  await mkdir(join(root, 'state'), { recursive: true });

  const pulumiPackage = dirname(fileURLToPath(import.meta.resolve('@pulumi/pulumi/package.json')));

  await symlink(pulumiPackage, join(projectDir, 'node_modules', '@pulumi', 'pulumi'));
  await symlink(PACKAGE_DIR, join(projectDir, 'node_modules', '@impz', 'pulumi'));

  await writeFile(
    join(projectDir, 'Pulumi.yaml'),
    `name: impz-test\nruntime: bun\nplugins:\n  providers:\n    - name: impz\n      path: ${join(PACKAGE_DIR, 'bin')}\n`,
  );

  await writeFile(join(projectDir, 'package.json'), '{"name":"impz-test"}');
  await writeFile(join(projectDir, 'index.ts'), program);

  const run: PulumiProject['run'] = async (args, env = {}) => {
    const child = Bun.spawn(['pulumi', ...args], {
      cwd: projectDir,
      env: { ...baseEnv, ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return { exitCode, stdout, stderr };
  };

  const init = await run(['stack', 'init', 'dev']);

  if (init.exitCode !== 0) {
    throw new Error(`pulumi stack init failed:\n${init.stderr}`);
  }

  return {
    run,
    writeProgram: (source) => writeFile(join(projectDir, 'index.ts'), source),
    remove: () => rm(root, { recursive: true, force: true }),
  };
}
