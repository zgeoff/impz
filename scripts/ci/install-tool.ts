import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import { getStepEnv } from '../lib/get-step-env.ts';
import { parseStepCommand } from '../lib/parse-step-command.ts';

type Contents =
  | { readonly kind: 'binary' }
  | { readonly kind: 'archived-binary'; readonly path: (version: string) => string }
  | { readonly kind: 'archived-folder'; readonly path: string; readonly binary: string };

interface Tool {
  readonly repo: string;
  readonly tag: (version: string) => string;
  readonly asset: (version: string) => string;
  readonly contents: Contents;
}

// Pinned releases, checked by sum: the runner's apt shellcheck is older and reports a different set
// of findings, and the hooks run these versions locally. pulumi/actions looks up even an exact
// version on raw.githubusercontent.com, which answers 503 under load, so pulumi comes from here too.
const tools: Readonly<Record<string, Tool>> = {
  shellcheck: {
    repo: 'koalaman/shellcheck',
    tag: (version) => version,
    asset: (version) => `shellcheck-${version}.linux.x86_64.tar.xz`,
    contents: { kind: 'archived-binary', path: (version) => `shellcheck-${version}/shellcheck` },
  },
  shfmt: {
    repo: 'mvdan/sh',
    tag: (version) => version,
    asset: (version) => `shfmt_${version}_linux_amd64`,
    contents: { kind: 'binary' },
  },
  actionlint: {
    repo: 'rhysd/actionlint',
    tag: (version) => `v${version}`,
    asset: (version) => `actionlint_${version}_linux_amd64.tar.gz`,
    contents: { kind: 'archived-binary', path: () => 'actionlint' },
  },
  zizmor: {
    repo: 'zizmorcore/zizmor',
    tag: (version) => version,
    asset: () => 'zizmor-x86_64-unknown-linux-gnu.tar.gz',
    contents: { kind: 'archived-binary', path: () => 'zizmor' },
  },
  hadolint: {
    repo: 'hadolint/hadolint',
    tag: (version) => version,
    asset: () => 'hadolint-linux-x86_64',
    contents: { kind: 'binary' },
  },
  pulumi: {
    repo: 'pulumi/pulumi',
    tag: (version) => `v${version}`,
    asset: (version) => `pulumi-v${version}-linux-x64.tar.gz`,
    contents: { kind: 'archived-folder', path: 'pulumi', binary: 'pulumi' },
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

  const prefix = name.toUpperCase();
  const version = getStepEnv(process.env, `${prefix}_VERSION`);
  const sum = getStepEnv(process.env, `${prefix}_SHA256`);
  const temp = getStepEnv(process.env, 'RUNNER_TEMP');
  const githubPath = getStepEnv(process.env, 'GITHUB_PATH');
  const work = join(temp, name);
  const download = join(work, 'download');
  const bin = join(temp, 'bin');

  mkdirSync(work, { recursive: true });

  // through gh with the job's token: under load, GitHub answers an anonymous release download with
  // a 504 Gateway Timeout for as long as the load lasts
  await $`gh release download ${tool.tag(version)} --repo ${tool.repo} --pattern ${tool.asset(version)} --output ${download} --clobber`;

  const downloaded = new Bun.CryptoHasher('sha256').update(readFileSync(download)).digest('hex');

  if (downloaded !== sum) {
    console.error(`${name} ${version} has sha256 ${downloaded}, want ${sum}`);

    process.exitCode = 1;

    return;
  }

  const installed = await match(tool.contents)
    .with({ kind: 'binary' }, () => {
      mkdirSync(bin, { recursive: true });
      copyFileSync(download, join(bin, name));
      chmodSync(join(bin, name), 0o755);

      return { pathEntry: bin, binary: join(bin, name) };
    })
    .with({ kind: 'archived-binary' }, async (contents) => {
      const member = contents.path(version);

      await $`tar -xf ${download} -C ${work} ${member}`;

      mkdirSync(bin, { recursive: true });
      copyFileSync(join(work, member), join(bin, name));
      chmodSync(join(bin, name), 0o755);

      return { pathEntry: bin, binary: join(bin, name) };
    })
    .with({ kind: 'archived-folder' }, async (contents) => {
      await $`tar -xf ${download} -C ${work} ${contents.path}`;

      const folder = join(work, contents.path);

      return { pathEntry: folder, binary: join(folder, contents.binary) };
    })
    .exhaustive();

  appendFileSync(githubPath, `${installed.pathEntry}\n`);

  const { GH_TOKEN: _token, ...probeEnv } = process.env;

  // the version probe runs the downloaded binary, which needs no GitHub access
  await $`${installed.binary} --version`.env(probeEnv);
}

if (import.meta.main) {
  await main();
}
