import type { Image, ImageBuildPhase, ImageOpEvent } from '@impz/api';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { BUILD_LOG_QUEUE_MAX_BYTES, createLogBudget } from './create-log-budget';
import type { LogLine } from './create-log-budget';
import type { BuildOutput } from './types';

// Bun's fetch gives up after 360 s without a byte and undici's after 300 s (headersTimeout
// before the headers, bodyTimeout between chunks), so a progress event this often keeps a
// client reading.
export const BUILD_KEEPALIVE_MS = 15_000;

export type Repeat = (durationMs: number, tick: () => void) => () => void;

export interface BuildReport {
  readonly setPhase: (phase: ImageBuildPhase) => void;
  readonly output: BuildOutput;
}

export interface ImageOpStreamOptions {
  readonly firstPhase: ImageBuildPhase;

  readonly signal: AbortSignal;

  readonly keepaliveMs: number;
  readonly now: () => number;

  // null for work that ended with its image, else the refusal or the error it ended with
  readonly record: (failure: unknown) => void;

  readonly repeat?: Repeat;

  readonly logs?: boolean;
}

type Outcome =
  | { readonly kind: 'ended'; readonly answer: Image | Refused }
  | { readonly kind: 'failed'; readonly error: unknown };

// The events of work that makes an image. Work that is refused ends the stream with its refusal as
// the last value, and work that throws ends it with the error.
export async function* runImageOp(
  run: (signal: AbortSignal, report: BuildReport) => Promise<Image | Refused>,
  options: Readonly<ImageOpStreamOptions>,
): AsyncGenerator<ImageOpEvent, Refused | undefined> {
  const startedAt = options.now();

  const state: {
    phase: ImageBuildPhase;
    step: string | null;
    changed: PromiseWithResolvers<void>;
  } = {
    phase: options.firstPhase,
    step: null,
    changed: Promise.withResolvers<void>(),
  };

  const lines: LogLine[] = [];
  const queued = { bytes: 0 };
  const logs = createLogBudget();

  const drainLines = (): LogLine[] => {
    queued.bytes = 0;

    return lines.splice(0);
  };

  const report: BuildReport = {
    setPhase: (phase) => {
      state.phase = phase;

      state.changed.resolve();
    },
    output: {
      emitLog: (line) => {
        if (options.logs !== true || options.signal.aborted) {
          return;
        }

        const bytes = Buffer.byteLength(line);
        const hasRoom = queued.bytes + bytes <= BUILD_LOG_QUEUE_MAX_BYTES;

        for (const admitted of logs.admit(line, hasRoom)) {
          lines.push(admitted);

          queued.bytes += Buffer.byteLength(admitted.text);
        }

        state.changed.resolve();
      },
      setStep: (step) => {
        state.step = step;

        state.changed.resolve();
      },
    },
  };

  const runToOutcome = async (): Promise<Outcome> => {
    try {
      const answer = await run(options.signal, report);

      const failure = isRefused(answer) ? answer : null;

      options.record(failure);

      return { kind: 'ended', answer };
    } catch (error) {
      options.record(error);

      return { kind: 'failed', error };
    }
  };

  const outcome = runToOutcome();
  const repeat = options.repeat ?? runOnInterval;
  const shown = { phase: state.phase, step: state.step };

  const buildProgress = (): ImageOpEvent => {
    shown.phase = state.phase;
    shown.step = state.step;

    return {
      type: 'progress',
      phase: state.phase,
      elapsedMs: options.now() - startedAt,
      ...(state.step !== null && { step: state.step }),
    };
  };

  yield buildProgress();

  for (;;) {
    const tick = Promise.withResolvers<'tick'>();

    const stopTimer = repeat(options.keepaliveMs, () => {
      tick.resolve('tick');
    });

    const ended = await Promise.race([outcome, tick.promise, state.changed.promise]);

    stopTimer();

    state.changed = Promise.withResolvers<void>();

    for (const line of drainLines()) {
      yield { type: 'log', ...line };
    }

    if (ended !== 'tick' && ended !== undefined) {
      for (const line of logs.drain()) {
        yield { type: 'log', ...line };
      }

      if (ended.kind === 'failed') {
        throw ended.error;
      }

      if (isRefused(ended.answer)) {
        return ended.answer;
      }

      yield { type: 'image', image: ended.answer };

      return undefined;
    }

    if (ended === 'tick' || shown.phase !== state.phase || shown.step !== state.step) {
      yield buildProgress();
    }
  }
}

function runOnInterval(durationMs: number, tick: () => void): () => void {
  const timer = setInterval(tick, durationMs);

  return () => {
    clearInterval(timer);
  };
}
