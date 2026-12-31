import type { BuildFailure } from './create-build-tail';

export function formatBuildFailure(failure: Readonly<BuildFailure>): string {
  const at = failure.step === null ? '' : ` at ${failure.step}`;
  const code = failure.exitCode === null ? '' : `, with exit code ${String(failure.exitCode)}`;

  return `docker build failed${at}${code}:\n${failure.lines.join('\n')}`;
}
