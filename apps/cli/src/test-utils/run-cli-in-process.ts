import { onTestFinished } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import type { CommandIO } from '../cli/command-io';
import { main } from '../main';
import type { SignalSource } from '../prompts/read-token';
import { buildStubSignals } from './build-stub-signals';
import type { CliResult, StartCliOptions } from './start-cli';

interface InProcessOptions extends StartCliOptions {
  readonly sleep?: (durationMs: number) => Promise<void>;
  readonly clock?: Clock;
  readonly signals?: SignalSource;
  readonly isStderrTerminal?: boolean;

  // what the command has printed so far, readable while it runs, such as from a stub impd
  readonly liveOutput?: { stdout: string; stderr: string };
}

export async function runCLIInProcess(options: Readonly<InProcessOptions>): Promise<CliResult> {
  const home = mkdtempSync(join(tmpdir(), 'impz-cli-home-'));

  onTestFinished(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const output = options.liveOutput ?? { stdout: '', stderr: '' };
  const piped = options.stdin === undefined ? [] : [Buffer.from(options.stdin)];
  const clock = options.clock ?? systemClock;

  const io: CommandIO = {
    env: { PATH: process.env['PATH'] ?? '', HOME: home, ...options.env },
    print: (line) => {
      output.stdout += `${line}\n`;
    },
    printError: (line) => {
      output.stderr += `${line}\n`;
    },
    writeOut: (chunk) => {
      output.stdout +=
        typeof chunk === 'string' ? chunk : decoders.stdout.decode(chunk, { stream: true });
    },
    writeErr: (chunk) => {
      output.stderr +=
        typeof chunk === 'string' ? chunk : decoders.stderr.decode(chunk, { stream: true });
    },
    isStdinTerminal: false,
    isStderrTerminal: options.isStderrTerminal ?? false,
    readStdin: () => Promise.resolve(options.stdin ?? ''),
    openStdin: () => Readable.from(piped),
    sleep: options.sleep ?? ((durationMs) => clock.sleep(durationMs)),
    clock,
    signals: options.signals ?? buildStubSignals().signals,
  };

  const outcome = await main(options.args, io);

  return { stdout: output.stdout, stderr: output.stderr, code: outcome.code };
}
