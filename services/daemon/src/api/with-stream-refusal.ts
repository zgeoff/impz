import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';

// Ends a stream that returned a refusal in its error, as a call that is refused does. Each event
// passes as the same object, because an event's ID and retry time are kept by its identity. A cancel
// goes straight to the stream, which may have a read open.
export function withStreamRefusal(
  events: AsyncIterator<unknown, unknown>,
  toError: (refused: Refused) => Promise<Error>,
): AsyncIterableIterator<unknown, unknown> {
  const stream: AsyncIterableIterator<unknown, unknown> = {
    next: async () => {
      const result = await events.next();

      if (result.done === true && isRefused(result.value)) {
        throw await toError(result.value);
      }

      return result;
    },
    return: (value) => events.return?.(value) ?? Promise.resolve({ done: true, value }),
    [Symbol.asyncIterator]: () => stream,
  };

  return stream;
}
