import { readFileSync } from 'node:fs';
import { isRecord } from '@zgeoff/std';

export interface Dockerfile {
  readonly path: string;
  readonly text: string;
}

export interface Problem {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const MIRROR = 'mirror.gcr.io/';

// A FROM line, with or without --platform, and a BuildKit syntax line; Docker reads a syntax line
// only as the file's first line, but Renovate reads it anywhere.
const MIRROR_REF =
  /^(?:\s*FROM\s+(?:--platform=\S+\s+)?|#\s*syntax\s*=\s*)mirror\.gcr\.io\/(?<path>[^\s:@]+)/iu;

// Renovate finds no release date for an image on mirror.gcr.io, so minimumReleaseAge holds each
// update of it until a package rule looks the image up on Docker Hub.
export function checkRenovateMirrors(
  dockerfiles: readonly Dockerfile[],
  renovateConfig: unknown,
): Problem[] {
  const overrides = collectOverrides(renovateConfig);

  return dockerfiles.flatMap((dockerfile) =>
    dockerfile.text.split('\n').flatMap((text, index) => {
      const path = MIRROR_REF.exec(text)?.groups?.['path'];

      if (path === undefined) {
        return [];
      }

      const lookup = path.replace(/^library\//u, '');

      if (overrides.get(`${MIRROR}${path}`) === lookup) {
        return [];
      }

      return [
        {
          file: dockerfile.path,
          line: index + 1,
          message: `renovate.json needs a docker package rule for ${MIRROR}${path} with overridePackageName "${lookup}"`,
        },
      ];
    }),
  );
}

function collectOverrides(renovateConfig: unknown): Map<string, string> {
  const overrides = new Map<string, string>();

  const rules =
    isRecord(renovateConfig) && Array.isArray(renovateConfig['packageRules'])
      ? renovateConfig['packageRules']
      : [];

  for (const rule of rules) {
    if (!isRecord(rule) || typeof rule['overridePackageName'] !== 'string') {
      continue;
    }

    const datasources = rule['matchDatasources'];

    if (Array.isArray(datasources) && !datasources.includes('docker')) {
      continue;
    }

    const names = Array.isArray(rule['matchPackageNames']) ? rule['matchPackageNames'] : [];

    for (const name of names) {
      if (typeof name === 'string') {
        overrides.set(name, rule['overridePackageName']);
      }
    }
  }

  return overrides;
}

function main(): void {
  const dockerfiles = listDockerfiles().map((path) => ({
    path,
    text: readFileSync(path, 'utf8'),
  }));

  const renovateConfig: unknown = JSON.parse(readFileSync('renovate.json', 'utf8'));
  const problems = checkRenovateMirrors(dockerfiles, renovateConfig);

  for (const problem of problems) {
    console.error(`${problem.file}:${String(problem.line)}: ${problem.message}`);
  }

  if (problems.length > 0) {
    process.exit(1);
  }

  console.log(
    `check-renovate-mirrors: ${String(dockerfiles.length)} Dockerfiles, each mirror.gcr.io image looks up its Docker Hub name`,
  );
}

function listDockerfiles(): string[] {
  const result = Bun.spawnSync(['git', 'ls-files', '-z', '--', '*Dockerfile*'], {
    stdout: 'pipe',
  });

  if (result.exitCode !== 0) {
    throw new Error('git ls-files failed');
  }

  return result.stdout.toString().split('\0').filter(Boolean);
}

if (import.meta.main) {
  main();
}
