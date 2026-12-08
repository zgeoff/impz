// Times one fetch of a set of random bytes between two processes over HTTP, and prints the time and
// the peak memory of each as JSON. Run it as `bun packages/daemon/bench/measure-peer-fetch.ts
// --data-dir <folder on a real disk> --bytes <n>`; each process runs under `bun test` for the utils.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const GIB = 1024 ** 3;
const TEST_TIMEOUT_MS = 3_600_000;
const SenderStartSchema = z.object({ url: z.string(), ticket: z.string() });
const SenderEndSchema = z.object({ peakRssMiB: z.number() });
const ReceiverEndSchema = z.object({ seconds: z.number(), peakRssMiB: z.number() });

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

function startChild(file: string, env: Readonly<Record<string, string>>) {
  return Bun.spawn(
    ['bun', 'test', join(import.meta.dir, file), '--timeout', String(TEST_TIMEOUT_MS)],
    { env: { ...process.env, ...env }, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
  );
}

// the first line of the child's output that is JSON, and the lines after it
async function readJsonLine(lines: AsyncIterator<string>): Promise<unknown> {
  for (;;) {
    const next = await lines.next();

    if (next.done) {
      throw new Error('the process ended before it printed its result');
    }

    if (next.value.startsWith('{')) {
      return JSON.parse(next.value);
    }
  }
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();

  let rest = '';

  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });

    const parts = rest.split('\n');

    rest = parts.pop() ?? '';
    yield* parts;
  }

  if (rest !== '') {
    yield rest;
  }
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
  const sender = startChild('serve-peer-set.ts', env);
  const senderLines = readLines(sender.stdout);

  try {
    const started = await readJsonLine(senderLines);

    const start = SenderStartSchema.parse(started);

    const receiver = startChild('fetch-peer-set.ts', {
      ...env,
      PEER_BENCH_URL: start.url,
      PEER_BENCH_TICKET: start.ticket,
    });

    const receiverEnd = await readJsonLine(readLines(receiver.stdout));

    const received = ReceiverEndSchema.parse(receiverEnd);

    if ((await receiver.exited) !== 0) {
      throw new Error('the receiver failed');
    }

    sender.stdin.write('done\n');

    await sender.stdin.end();

    const senderEnd = await readJsonLine(senderLines);

    const served = SenderEndSchema.parse(senderEnd);

    process.stdout.write(
      `${JSON.stringify({
        sizeBytes,
        seconds: received.seconds,
        bytesPerSecond: Math.round(sizeBytes / received.seconds),
        senderPeakRssMiB: served.peakRssMiB,
        receiverPeakRssMiB: received.peakRssMiB,
      })}\n`,
    );
  } finally {
    sender.kill();

    rmSync(runDir, { recursive: true, force: true });
  }
}

await main();
