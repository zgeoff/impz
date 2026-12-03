import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickCLIAttachment } from './pick-cli-attachment.ts';
import { verifyDigests } from './verify-digests.ts';

// Attaches this run's CLI build to the newest release when that release tags the commit under
// test, SHA256SUMS last. The tag of a merged release PR names the merge commit, so only the run of
// that commit attaches. The tagged output tells the attestation step to run.
function main(): void {
  const directory = readEnv('CLI_DIR');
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
    appendFileSync(outputs, 'tagged=false\n');

    return;
  }

  const tag = latest.stdout;
  const names = verifyDigests(directory, 'SHA256SUMS');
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

  const plan = pickCLIAttachment(tagged.stdout, sha, assets.stdout.split('\n'));

  if (plan.isStranded) {
    throw new Error(
      `${tag} holds CLI binaries but no SHA256SUMS, and it tags ${tagged.stdout}, not ${sha}; rerun the publish job of that commit's main run`,
    );
  }

  if (plan.shouldUpload) {
    for (const files of [names, ['SHA256SUMS']]) {
      const paths = files.map((name) => join(directory, name));
      const upload = runGh(['release', 'upload', tag, ...paths, '--clobber', '--repo', repository]);

      if (upload.exitCode !== 0) {
        throw new Error(`cannot upload ${files.join(', ')} to ${tag}: ${upload.stderr}`);
      }
    }
  }

  appendFileSync(outputs, `tagged=${String(plan.isTagged)}\n`);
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
