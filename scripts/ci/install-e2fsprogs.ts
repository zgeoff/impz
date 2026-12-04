import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import { getStepEnv } from '../lib/get-step-env.ts';

// The runner's e2fsprogs, 1.47.0, cannot write an image with `mke2fs -d <tar>`, which 1.47.1 added.
// This builds the pinned release against the libarchive that the step before it installs, and puts
// it on the PATH.
async function main(): Promise<void> {
  const version = getStepEnv(process.env, 'E2FSPROGS_VERSION');
  const sum = getStepEnv(process.env, 'E2FSPROGS_SHA256');
  const temp = getStepEnv(process.env, 'RUNNER_TEMP');
  const githubPath = getStepEnv(process.env, 'GITHUB_PATH');
  const work = join(temp, 'e2fsprogs-build');
  const prefix = join(temp, 'e2fsprogs');
  const archive = join(work, `e2fsprogs-${version}.tar.xz`);
  const source = join(work, `e2fsprogs-${version}`);
  const path = `pub/linux/kernel/people/tytso/e2fsprogs/v${version}/e2fsprogs-${version}.tar.xz`;

  // a mirror can take minutes to connect, stall mid-transfer or ask for a long Retry-After, so each
  // host gets a bounded try, and the second host serves the same file
  const urls = [`https://mirrors.edge.kernel.org/${path}`, `https://cdn.kernel.org/${path}`];

  mkdirSync(work, { recursive: true });

  if (!(await probeDownload(urls, archive, `e2fsprogs ${version}`, sum))) {
    process.exitCode = 1;

    return;
  }

  await $`tar -xJf ${archive} -C ${work}`;

  // the cron, udev and systemd files install under /etc, which the runner's user cannot write
  const systemFiles = [
    '--with-crond-dir=no',
    '--with-udev-rules-dir=no',
    '--with-systemd-unit-dir=no',
  ];

  await $`${join(source, 'configure')} --prefix=${prefix} --disable-nls ${systemFiles}`
    .cwd(source)
    .quiet();

  await $`make -j${String(availableParallelism())}`.cwd(source).quiet();
  await $`make install`.cwd(source).quiet();

  appendFileSync(githubPath, `${join(prefix, 'sbin')}\n${join(prefix, 'bin')}\n`);

  await $`${join(prefix, 'sbin', 'mke2fs')} -V`;
}

// true once a host's file has the pinned sum: curl can exit 0 with an error page, so the sum
// decides whether to move to the next host
async function probeDownload(
  urls: readonly string[],
  archive: string,
  name: string,
  sum: string,
): Promise<boolean> {
  for (const url of urls) {
    const result =
      await $`curl --fail --silent --show-error --location --connect-timeout 30 --max-time 120 --retry 2 --retry-all-errors --retry-max-time 240 --output ${archive} ${url}`.nothrow();

    if (result.exitCode !== 0) {
      console.error(`${name} download from ${url} failed with exit ${result.exitCode}`);
      continue;
    }

    const downloaded = new Bun.CryptoHasher('sha256').update(readFileSync(archive)).digest('hex');

    if (downloaded === sum) {
      return true;
    }

    console.error(`${name} from ${url} has sha256 ${downloaded}, want ${sum}`);
  }

  return false;
}

if (import.meta.main) {
  await main();
}
