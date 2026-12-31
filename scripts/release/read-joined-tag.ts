import { pickInspectStep } from './pick-inspect-step.ts';
import type { InspectResult } from './pick-inspect-step.ts';

// A release tool cannot import the Clock of @zgeoff/std, so the caller passes its sleep alone.
export interface ReadJoinedTagDeps {
  readonly inspect: (taggedImage: string, args: readonly string[]) => Promise<InspectResult>;
  readonly sleep: (delayMs: number) => Promise<void>;
  readonly log: (line: string) => void;
}

const INSPECT_RETRY_MS = 5000;

export async function readJoinedTag(
  deps: ReadJoinedTagDeps,
  taggedImage: string,
  args: readonly string[],
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await deps.inspect(taggedImage, args);

    const step = pickInspectStep(result, taggedImage, attempt);

    if (step.kind === 'done') {
      return step.stdout;
    }

    if (step.kind === 'fail') {
      throw new Error(step.message);
    }

    if (step.kind === 'retry') {
      deps.log(step.message);

      await deps.sleep(INSPECT_RETRY_MS);

      continue;
    }

    // a release tool cannot import ts-pattern, so this assignment fails the type check instead
    // when a new step kind has no branch above
    const unhandled: never = step;

    throw new Error(`no branch runs the inspect step ${JSON.stringify(unhandled)}`);
  }
}
