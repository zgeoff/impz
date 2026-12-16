interface ExitResult {
  readonly exitCode: number;
  readonly stderr: string;
}

export function buildExitError(argv: readonly string[], result: Readonly<ExitResult>): Error {
  return new Error(`${argv.join(' ')} exited ${String(result.exitCode)}: ${result.stderr.trim()}`);
}
