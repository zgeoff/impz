import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatStepValues } from '../lib/format-step-values.ts';
import { pickReleaseAttachment } from './pick-release-attachment.ts';
import { verifyDigests } from './verify-digests.ts';

// Attaches this run's build to the newest release when that release tags the commit under test:
// each file of SHA256SUMS that the release lacks, then SHA256SUMS. It replaces nothing, so a rerun
// finishes what an earlier attempt left. The tagged output tells the later steps to run.
function main(): void {
  const directory = readEnv('ASSETS_DIR');
  const repository = readEnv('REPOSITORY');
  const sha = readEnv('SHA');
  const outputs = readEnv('GITHUB_OUTPUT');

  const latest = runGh([
    'release',
    'view',
    '--repo',
    repository,
    '--json',
    'tagName',
    '--jq',
    '.tagName',
  ]);

  if (latest.exitCode !== 0) {
    appendFileSync(outputs, formatStepValues({ tagged: 'false' }));

    return;
  }

  const tag = latest.stdout;
  const names = [...verifyDigests(directory, 'SHA256SUMS'), 'SHA256SUMS'];
  const tagged = runGh(['api', `repos/${repository}/commits/${tag}`, '--jq', '.sha']);

  const assets = runGh([
    'release',
    'view',
    tag,
    '--repo',
    repository,
    '--json',
    'assets',
    '--jq',
    '.assets[].name',
  ]);

  if (assets.exitCode !== 0) {
    throw new Error(`cannot read the assets of ${tag}: ${assets.stderr}`);
  }

  const plan = pickReleaseAttachment(tagged.stdout, sha, names, assets.stdout.split('\n'));

  // SHA256SUMS goes up on its own, after the files it lists
  const files = plan.uploads.filter((name) => name !== 'SHA256SUMS');
  const sums = plan.uploads.filter((name) => name === 'SHA256SUMS');

  for (const batch of [files, sums]) {
    if (batch.length === 0) {
      continue;
    }

    const paths = batch.map((name) => join(directory, name));
    const upload = runGh(['release', 'upload', tag, ...paths, '--repo', repository]);

    if (upload.exitCode !== 0) {
      throw new Error(`cannot upload ${batch.join(', ')} to ${tag}: ${upload.stderr}`);
    }
  }

  appendFileSync(
    outputs,
    formatStepValues({
      tagged: String(plan.isTagged),
      tag,
      version: tag.replace(/^v/u, ''),
    }),
  );
}

function readEnv(name: string): string {
  const value = process.env[name];

  if (value === undefined || value === '') {
    throw new Error(`the step sets no ${name} in its env`);
  }

  return value;
}

function runGh(args: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['gh', ...args]);

  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

if (import.meta.main) {
  main();
}
