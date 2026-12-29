export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  readonly env?: Readonly<Record<string, string>>;

  readonly signal?: AbortSignal;

  // written to the command's stdin; none leaves it closed
  readonly stdin?: string;
}

export type CommandRunner = (
  argv: readonly string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export type StreamedRunner = (
  argv: readonly string[],
  onStdout: (chunk: Uint8Array) => Promise<void>,
  signal: AbortSignal,
) => Promise<CommandResult>;

export interface StreamedCommand {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly done: Promise<void>;
  readonly stop: () => Promise<void>;
}

export interface StreamRunner {
  readonly readFrom: (argv: readonly string[]) => StreamedCommand;

  readonly writeTo: (
    argv: readonly string[],
    input: ReadableStream<Uint8Array>,
    options?: StreamWriteOptions,
  ) => Promise<void>;
}

interface StreamWriteOptions {
  readonly signal?: AbortSignal;
  readonly idleMs?: number;
}
