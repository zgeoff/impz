import invariant from 'tiny-invariant';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { isRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import { StopRefusalError } from './stop-refusal-error';
import type { StopHooks, StopNotice, StopPart, StopTarget, StopWrite } from './types';

interface StopRequest<T> {
  readonly imp: T;
  readonly parts: readonly StopPart[];
  readonly notice: StopNotice;
  readonly transition: () => Promise<T>;
  readonly refresh: () => Promise<T>;
}

export async function runStop<T extends StopTarget & { readonly state: string }>(
  request: StopRequest<T>,
): Promise<T> {
  const imp = request.imp;
  const notice = request.notice;
  const target = { id: imp.id, name: imp.name };

  const answers = await Promise.all(
    request.parts.map(async (part) => ({
      name: part.name,
      codes: part.hookCodes?.stop,
      required: notice.how === 'forced' && part.hooks?.requiredStopRows === 'forced',
      answer: part.hooks === undefined ? null : await askPart(part.hooks, target, notice),
    })),
  );

  for (const result of answers) {
    const answer = result.answer;

    if (result.required && typeof answer !== 'function') {
      throw new Error(`Missing forced stop writes from ${result.name}`);
    }

    if (isRefused(answer)) {
      invariant(
        result.codes?.includes(answer.code) === true,
        `${result.name}: undeclared stop refusal ${answer.code}`,
      );
    }

    if (answer instanceof Error || isRefused(answer)) {
      if (notice.how === 'asked') {
        throw answer instanceof Error ? answer : new StopRefusalError(answer);
      }

      if (notice.how === 'ifUnused') {
        return imp;
      }
    }
  }

  const after = await request.transition();

  if (after.state !== notice.to || imp.state === notice.to) {
    return after;
  }

  let changed = false;

  for (const result of answers) {
    const answer = result.answer;

    if (typeof answer === 'function') {
      changed = true;

      try {
        await answer();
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

  return changed ? request.refresh() : after;
}

async function askPart(
  hooks: StopHooks,
  target: StopTarget,
  notice: StopNotice,
): Promise<Error | Refused | StopWrite | null> {
  const deadline = AbortSignal.timeout(10_000);
  const timeout = Promise.withResolvers<Error>();

  const expire = () => {
    timeout.resolve(new Error('stop hook timed out'));
  };

  deadline.addEventListener('abort', expire, { once: true });

  try {
    return await Promise.race([hooks.beforeStop(target, notice, deadline), timeout.promise]);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    deadline.removeEventListener('abort', expire);
  }
}
