// Pushes the real memory file (--mem) and the real disk (--disk) of an imp, each at least 2 GiB,
// through `oci-fetch blob-put` to a local registry:2 container, and prints the time and peak memory
// of each push as JSON. It exits 1 without a qualifying upload.
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectInputProblems } from './collect-input-problems';
import { collectOutcomeProblems } from './collect-outcome-problems';

const REPOSITORY_ROOT = resolve(import.meta.dir, '..', '..', '..');

interface UploadMeasurement {
  readonly part: string;
  readonly sizeBytes: number;
  readonly seconds: number;
  readonly peakRssMiB: number;
  readonly exitCode: number;
  readonly isStored: boolean;
}

function readFlag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);

  return at === -1 ? undefined : process.argv[at + 1];
}

async function runText(argv: readonly string[], cwd?: string): Promise<string> {
  const child = Bun.spawn([...argv], {
    ...(cwd !== undefined && { cwd }),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();

  const exitCode = await child.exited;

  if (exitCode !== 0) {
    throw new Error(`${argv.join(' ')} exited ${String(exitCode)}: ${await stderr}`);
  }

  return stdout;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');

  for await (const chunk of createReadStream(path)) {
    if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
      hash.update(chunk);
    }
  }

  return `sha256:${hash.digest('hex')}`;
}

async function upload(
  bin: string,
  repository: string,
  part: string,
  path: string,
): Promise<UploadMeasurement> {
  const sizeBytes = statSync(path).size;

  const digest = await hashFile(path);

  const startedAtMs = performance.now();
  const mediaType = `application/vnd.impz.part.${part}.v1`;

  const child = Bun.spawn([bin, 'blob-put', repository, digest, String(sizeBytes), mediaType], {
    stdin: Bun.file(path),
    stdout: 'ignore',
    stderr: 'inherit',
  });

  // VmHWM is the peak resident memory of the process so far, so the last read before it exits is
  // its peak
  let peakKiB = 0;

  const watcher = setInterval(() => {
    try {
      const status = readFileSync(`/proc/${String(child.pid)}/status`, 'utf8');
      const hwm = /^VmHWM:\s+(?<kib>\d+) kB$/mv.exec(status);

      peakKiB = Math.max(peakKiB, Number(hwm?.groups?.['kib'] ?? 0));
    } catch {
      // the process has exited
    }
  }, 50);

  const exitCode = await child.exited;

  clearInterval(watcher);

  const stored = Bun.spawn([bin, 'blob-has', repository, digest, mediaType], {
    stdout: 'ignore',
    stderr: 'ignore',
  });

  const isStored = (await stored.exited) === 0;

  return {
    part,
    sizeBytes,
    seconds: Math.round((performance.now() - startedAtMs) / 100) / 10,
    peakRssMiB: Math.round(peakKiB / 1024),
    exitCode,
    isStored,
  };
}

const memory = readFlag('mem');
const disk = readFlag('disk');

const inputProblems = collectInputProblems([
  { part: 'mem', path: memory, sizeBytes: memory === undefined ? 0 : statSync(memory).size },
  { part: 'disk', path: disk, sizeBytes: disk === undefined ? 0 : statSync(disk).size },
]);

if (memory === undefined || disk === undefined || inputProblems.length > 0) {
  process.stderr.write(`${inputProblems.join('\n')}\n`);
  process.exit(1);
}

const work = mkdtempSync(join('/var/tmp', 'artifact-upload-'));
const container = `impz-upload-bench-${String(process.pid)}`;

try {
  const bin = join(work, 'oci-fetch');

  await runText(['go', 'build', '-o', bin, '.'], join(REPOSITORY_ROOT, 'host', 'oci-fetch'));

  await runText([
    'docker',
    'run',
    '-d',
    '--rm',
    '--name',
    container,
    '-p',
    '127.0.0.1::5000',
    'registry:2',
  ]);

  const mapping = await runText(['docker', 'port', container, '5000/tcp']);

  const port = mapping.trim().split(':').at(-1) ?? '5000';
  const repository = `127.0.0.1:${port}/impz/artifacts`;

  // the registry needs a moment to listen
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await fetch(`http://127.0.0.1:${port}/v2/`).catch(() => null);

    if (response?.ok === true) {
      break;
    }

    await Bun.sleep(200);
  }

  const results = [
    await upload(bin, repository, 'mem', memory),
    await upload(bin, repository, 'disk', disk),
  ];

  process.stdout.write(`${JSON.stringify({ repository, results }, null, 2)}\n`);

  const problems = collectOutcomeProblems(results);

  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);

    process.exitCode = 1;
  }
} finally {
  await Bun.spawn(['docker', 'rm', '-f', container], { stdout: 'ignore', stderr: 'ignore' }).exited;

  rmSync(work, { recursive: true, force: true });
}
