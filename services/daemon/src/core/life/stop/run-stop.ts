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

  const finish = await prepareStop(imp, request.parts, notice);

  if (finish === null) {
    return imp;
  }

  const after = await request.transition();

  if (after.state !== notice.to || imp.state === notice.to) {
    return after;
  }

  const changed = await finish();

  return changed ? request.refresh() : after;
}

interface StoredNotice {
  readonly required: readonly string[];
  readonly recovery: boolean;
}

export async function prepareStop(
  imp: StopTarget,
  parts: readonly StopPart[],
  notice: StopNotice,
  stored?: StoredNotice,
): Promise<((run?: (write: StopWrite) => Promise<void>) => Promise<boolean>) | null> {
  const target = { id: imp.id, name: imp.name };

  const answers = await Promise.all(
    parts.map(async (part) => ({
      name: part.name,
      codes: part.hookCodes?.stop,
      required:
        stored === undefined
          ? notice.how === 'forced' && part.hooks?.requiredStopRows === 'forced'
          : stored.required.includes(part.name),
      answer: part.hooks === undefined ? null : await askPart(part.hooks, target, notice),
    })),
  );

  for (const result of answers) {
    const answer = result.answer;

    if (stored === undefined && result.required && typeof answer !== 'function') {
      throw new Error(`Missing forced stop writes from ${result.name}`);
    }

    if (notice.to === 'gone') {
      continue;
    }

    if (isRefused(answer)) {
      invariant(
        result.codes?.includes(answer.code) === true,
        `${result.name}: undeclared stop refusal ${answer.code}`,
      );
    }

    if (answer instanceof Error || isRefused(answer)) {
      if (notice.how === 'asked' && stored?.recovery !== true) {
        throw answer instanceof Error ? answer : new StopRefusalError(answer);
      }

      if (notice.how === 'ifUnused') {
        return null;
      }
    }
  }

  return async (run = (write) => write()) => {
    let changed = false;

    for (const name of stored?.required ?? []) {
      if (!answers.some((result) => result.name === name && typeof result.answer === 'function')) {
        throw new Error(`Missing forced stop writes from ${name}`);
      }
    }

    for (const result of answers) {
      const answer = result.answer;

      if (typeof answer === 'function') {
        changed = true;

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

    return changed;
  };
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
