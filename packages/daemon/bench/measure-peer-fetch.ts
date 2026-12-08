// Times one fetch of a set of random bytes between two test impds, each in a process of its own,
// over the sender's API server, and prints the time and the peak memory of each as JSON. Run it as
// `bun packages/daemon/bench/measure-peer-fetch.ts --data-dir <folder on a real disk> --bytes <n>`.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PEER_BENCH_MESSAGES } from './peer-bench-messages';
import { readJsonLines } from './read-json-lines';
import { stopBenchChild } from './stop-bench-child';

const GIB = 1024 ** 3;
const STOP_GRACE_MS = 30_000;

function readFlag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);

  return at === -1 ? undefined : process.argv[at + 1];
}

async function readFilesystemType(path: string): Promise<string> {
  const child = Bun.spawn(['stat', '-f', '-c', '%T', path], { stdout: 'pipe' });

  const text = await new Response(child.stdout).text();

  await child.exited;

  return text.trim();
}

// NO_PROXY keeps the receiver's fetch of the sender off a proxy that the shell names
function startChild(file: string, env: Readonly<Record<string, string>>) {
  return Bun.spawn(['bun', join(import.meta.dir, file)], {
    env: { ...process.env, NO_PROXY: '*', ...env },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  });
}

async function main(): Promise<void> {
  const dataDir = readFlag('data-dir');
  const sizeBytes = Number(readFlag('bytes') ?? 2 * GIB);

  if (dataDir === undefined) {
    throw new Error('pass --data-dir <a folder on a real disk>');
  }

  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new Error('--bytes is not a positive whole number');
  }

  mkdirSync(dataDir, { recursive: true });

  const filesystem = await readFilesystemType(dataDir);

  if (filesystem === 'tmpfs' || filesystem === 'ramfs') {
    throw new Error(`--data-dir is on ${filesystem}, which holds the bytes in RAM`);
  }

  // a folder of this run's own, so the cleanup removes nothing that --data-dir held before
  const runDir = mkdtempSync(join(dataDir, 'peer-bench-'));
  const env = { PEER_BENCH_DATA_DIR: runDir, PEER_BENCH_BYTES: String(sizeBytes) };
  const receiver = startChild('fetch-peer-set.ts', env);
  const sender = startChild('serve-peer-set.ts', env);

  try {
    const receiverLines = readJsonLines(receiver.stdout);
    const senderLines = readJsonLines(sender.stdout);

    const receiverLine = await receiverLines.readNext();

    const receiverKey = PEER_BENCH_MESSAGES.receiverKey.parse(receiverLine);

    await sender.stdin.write(`${JSON.stringify(receiverKey)}\n`);
    await sender.stdin.flush();

    const readyLine = await senderLines.readNext();

    const ready = PEER_BENCH_MESSAGES.senderReady.parse(readyLine);

    await receiver.stdin.write(`${JSON.stringify(ready)}\n`);
    await receiver.stdin.end();

    const fetchedLine = await receiverLines.readNext();

    const fetched = PEER_BENCH_MESSAGES.fetched.parse(fetchedLine);

    if ((await receiver.exited) !== 0) {
      throw new Error('the receiver failed');
    }

    await sender.stdin.write('{}\n');
    await sender.stdin.end();

    const servedLine = await senderLines.readNext();

    const served = PEER_BENCH_MESSAGES.served.parse(servedLine);

    if ((await sender.exited) !== 0) {
      throw new Error('the sender failed');
    }

    process.stdout.write(
      `${JSON.stringify({
        sizeBytes,
        seconds: fetched.seconds,
        bytesPerSecond: Math.round(sizeBytes / fetched.seconds),
        senderPeakRssMiB: served.peakRssMiB,
        receiverPeakRssMiB: fetched.peakRssMiB,
      })}\n`,
    );
  } finally {
    // each child removes its own folders outside runDir when its stdin ends, which a kill skips
    await Promise.all([
      stopBenchChild(receiver, STOP_GRACE_MS),
      stopBenchChild(sender, STOP_GRACE_MS),
    ]);

    rmSync(runDir, { recursive: true, force: true });
  }
}

await main();
