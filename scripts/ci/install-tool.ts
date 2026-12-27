import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import { getStepEnv } from '../lib/get-step-env.ts';
import { parseStepCommand } from '../lib/parse-step-command.ts';
import { buildToolInstallDependencies } from './build-tool-install-dependencies.ts';
import { buildToolInstallPlan } from './build-tool-install-plan.ts';
import { runToolInstall } from './run-tool-install.ts';
import type { PinnedTool } from './types.ts';

// Each release is pinned here alone, with its sum, so a job in pr.yml and its copy in main.yml can't
// drift. pulumi/actions looks up even an exact version on raw.githubusercontent.com, which answers
// 503 under load, so pulumi comes from here too.
const tools: Readonly<Record<string, PinnedTool>> = {
  zizmor: {
    repo: 'zizmorcore/zizmor',
    version: 'v1.30.1',
    sha256: 'e65324f4430c2717591937edcec90ccbefaf14c174f8ec9415e03ca875b46e1a',
    tag: 'v1.30.1',
    asset: 'zizmor-x86_64-unknown-linux-gnu.tar.gz',
    contents: { kind: 'archived-binary', member: 'zizmor' },
  },
  hadolint: {
    repo: 'hadolint/hadolint',
    version: 'v2.15.1',
    sha256: 'c7187db94eeeeca956519a6af171adc31453941a1e777961f6e680f697c8c507',
    tag: 'v2.15.1',
    asset: 'hadolint-linux-x86_64',
    contents: { kind: 'binary' },
  },
  pulumi: {
    repo: 'pulumi/pulumi',
    version: '3.281.0',
    sha256: '8518ab4ea43bc32825b4c618d80657e201258e16c32f98b745b51cf8ef28a8da',
    tag: 'v3.281.0',
    asset: 'pulumi-v3.281.0-linux-x64.tar.gz',
    contents: { kind: 'archived-folder', member: 'pulumi', binary: 'pulumi' },
  },
};

async function main(): Promise<void> {
  const command = parseStepCommand(
    'install-tool.ts',
    [{ name: 'tool', choices: Object.keys(tools) }],
    process.argv.slice(2),
  );

  if (!command.isValid) {
    console.error(command.usage);

    process.exitCode = 2;

    return;
  }

  const [name] = command.values;
  const tool = name === undefined ? undefined : tools[name];

  invariant(name !== undefined && tool, 'the parser accepts only a listed tool');

  const githubPath = getStepEnv(process.env, 'GITHUB_PATH');
  const plan = buildToolInstallPlan(name, tool, getStepEnv(process.env, 'RUNNER_TEMP'));

  const outcome = await runToolInstall(plan, buildToolInstallDependencies(process.env, githubPath));

  match(outcome)
    .with({ kind: 'installed' }, () => {})
    .with({ kind: 'sum-mismatch' }, (mismatch) => {
      console.error(`${name} ${tool.version} has sha256 ${mismatch.sha256}, want ${tool.sha256}`);

      process.exitCode = 1;
    })
    .with({ kind: 'command-failed' }, (failure) => {
      console.error(`${name} ${tool.version}: ${failure.command} exited ${failure.exitCode}`);

      process.exitCode = 1;
    })
    .exhaustive();
}

if (import.meta.main) {
  await main();
}
