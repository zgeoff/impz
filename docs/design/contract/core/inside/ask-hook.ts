interface Answered<T> {
  readonly kind: 'answer';
  readonly value: T;
}

interface NoAnswer {
  readonly kind: 'no answer';
  readonly why: string;
}

export const HOOK_LIMIT_MS = 10_000;

// The core never waits longer than the limit. A hook that threw or ran out of time gave no answer,
// and the caller does what the page about the life of an imp says for that hook.
export async function askHook<T>(
  hook: (signal: AbortSignal) => Promise<T>,
  limitMs: number = HOOK_LIMIT_MS,
): Promise<Answered<T> | NoAnswer> {
  const limit = new AbortController();

  const late = Promise.withResolvers<NoAnswer>();

  const timer = setTimeout(() => {
    late.resolve({ kind: 'no answer', why: `no answer in ${limitMs} ms` });
    limit.abort();
  }, limitMs);

  const waitForAnswer = async (): Promise<Answered<T>> => ({
    kind: 'answer',
    value: await hook(limit.signal),
  });

  try {
    return await Promise.race([waitForAnswer(), late.promise]);
  } catch (error) {
    return { kind: 'no answer', why: String(error) };
  } finally {
    clearTimeout(timer);
  }
}
