export interface InspectResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type InspectStep =
  | { readonly kind: 'done'; readonly stdout: string }
  | { readonly kind: 'retry'; readonly message: string }
  | { readonly kind: 'fail'; readonly message: string };

const INSPECT_TRIES = 6;

// Only docker's exact answer for a missing tag retries: GHCR gives it for a few seconds after the
// push that wrote the tag. Any other error, even one that mentions "not found", fails at once.
export function pickInspectStep(
  result: InspectResult,
  taggedImage: string,
  attempt: number,
): InspectStep {
  if (result.exitCode === 0) {
    return { kind: 'done', stdout: result.stdout };
  }

  const stderr = result.stderr.trim();

  if (stderr === `ERROR: ${taggedImage}: not found` && attempt < INSPECT_TRIES) {
    return {
      kind: 'retry',
      message: `::warning::try ${attempt} of ${INSPECT_TRIES} to read ${taggedImage} found no tag yet`,
    };
  }

  return {
    kind: 'fail',
    message: `cannot read ${taggedImage} after the join: try ${attempt} exited ${result.exitCode}: ${stderr || 'no stderr'}`,
  };
}
