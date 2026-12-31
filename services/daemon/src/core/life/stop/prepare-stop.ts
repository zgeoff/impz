import invariant from 'tiny-invariant';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StartTimer } from '../../../platform/process/start-timer';
import { buildRefused, isRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import { askHook } from '../hooks/ask-hook';
import { StopRefusalError } from './stop-refusal-error';
import type { StopHooks, StopNotice, StopPart, StopTarget, StopWrite } from './types';

interface StopAsk {
  readonly startTimer?: StartTimer | undefined;

  // what the stored work says, for a stop that a restart can cut
  readonly stored?: { readonly required: readonly string[]; readonly recovery: boolean };
}

export async function prepareStop(
  imp: StopTarget,
  parts: readonly StopPart[],
  notice: StopNotice,
  ask: StopAsk = {},
): Promise<((run: (write: StopWrite) => Promise<void>) => Promise<void>) | Refused> {
  const target = { id: imp.id, name: imp.name };
  const stored = ask.stored;

  const guestIsOptIn =
    notice.to === 'sleeping' && notice.how !== 'forced' && stored?.recovery === false;

  const withoutGuest = { to: notice.to, how: notice.how };

  const answers = await Promise.all(
    parts.map(async (part) => {
      const hooks = part.hooks;
      const partNotice = guestIsOptIn && hooks?.guestForSleep !== true ? withoutGuest : notice;

      return {
        name: part.name,
        codes: part.hookCodes?.stop,
        required:
          stored === undefined
            ? notice.how === 'forced' && hooks?.requiredStopRows === 'forced'
            : stored.required.includes(part.name),
        answer: await askPart(hooks?.beforeStop, target, partNotice, ask.startTimer),
      };
    }),
  );

  for (const result of answers) {
    const answer = result.answer;

    if (stored === undefined && result.required && typeof answer !== 'function') {
      throw new Error(`Missing forced stop writes from ${result.name}`);
    }

    if (notice.to === 'gone') {
      continue;
    }

    if (isRefused(answer) && result.codes?.includes(answer.code) !== true) {
      invariant(
        stored?.recovery === true && !result.required,
        `${result.name}: undeclared stop refusal ${answer.code}`,
      );

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('{part}: undeclared stop refusal {code} during recovery', {
          part: result.name,
          code: answer.code,
        });

      continue;
    }

    if (stored?.recovery !== true && (answer instanceof Error || isRefused(answer))) {
      if (notice.how === 'asked') {
        throw answer instanceof Error ? answer : new StopRefusalError(answer);
      }

      if (notice.how === 'ifUnused') {
        return isRefused(answer)
          ? answer
          : buildRefused('SLEEP_FAILED', `${result.name} could not agree to the sleep.`);
      }
    }
  }

  return async (run) => {
    for (const name of stored?.required ?? []) {
      if (!answers.some((result) => result.name === name && typeof result.answer === 'function')) {
        throw new Error(`Missing forced stop writes from ${name}`);
      }
    }

    for (const result of answers) {
      const answer = result.answer;

      if (typeof answer === 'function') {
        try {
          await run(answer);
        } catch (error) {
          if (result.required) {
            throw error;
          }

          getImpdLogger('imps')
            .with({ imp: imp.name })
            .warning('could not write stop rows for {part}', { part: result.name });
        }
      }
    }
  };
}

async function askPart(
  hook: StopHooks['beforeStop'] | undefined,
  target: StopTarget,
  notice: StopNotice,
  startTimer: StartTimer | undefined,
): Promise<Error | Refused | StopWrite | null> {
  if (hook === undefined) {
    return null;
  }

  const reply = await askHook((signal) => hook(target, notice, signal), { startTimer });

  return reply.kind === 'answer' ? reply.value : reply.error;
}
