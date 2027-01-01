import type { CommandRunner, StreamedRunner } from '@impz/shared/commands/types';
import type { Refused } from '../../../core/tables/refused';
import type { TarUsage } from './types';
import { writeStreamedTar } from './write-streamed-tar';
import type { TreeLimits, WriteStreamedTarOptions } from './write-streamed-tar';

export interface WriteOciTarOptions {
  readonly ref: string;
  readonly tarPath: string;
  readonly limits: Readonly<TreeLimits>;
  readonly signal: AbortSignal;
  readonly grow: (totalBytes: number, writtenBytes: number) => Promise<void>;
  readonly runStreamed: StreamedRunner;
  readonly run: CommandRunner;
  readonly startTar: WriteStreamedTarOptions['startTar'];
  readonly countTreeBytes: WriteStreamedTarOptions['countTreeBytes'];
  readonly startTimer: WriteStreamedTarOptions['startTimer'];
}

export function writeOciTar(options: Readonly<WriteOciTarOptions>): Promise<TarUsage | Refused> {
  return writeStreamedTar({
    tarPath: options.tarPath,
    limits: options.limits,
    signal: options.signal,
    source: `oci-fetch export ${options.ref}`,
    run: options.run,
    grow: options.grow,
    startTimer: options.startTimer,
    startTar: options.startTar,
    countTreeBytes: options.countTreeBytes,
    runExport: (onStdout, signal) =>
      options.runStreamed(['oci-fetch', 'export', options.ref], onStdout, signal),
  });
}
