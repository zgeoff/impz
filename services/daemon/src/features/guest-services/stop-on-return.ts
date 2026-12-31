// A generator that waits on a follow's next chunk runs no `finally` until
// one comes, so a reader that stops closes the streams first: their reads
// end, and the generator returns. A generator that ends by itself stops too.
export function stopOnReturn<T, Last>(
  generator: Readonly<AsyncGenerator<T, Last | undefined, undefined>>,
  stop: () => void,
): AsyncIteratorObject<T, Last | undefined, undefined> {
  const stopIteration = (): Promise<IteratorResult<T, Last | undefined>> => {
    stop();

    return generator.return(undefined);
  };

  const readNext = async (): Promise<IteratorResult<T, Last | undefined>> => {
    try {
      const result = await generator.next();

      if (result.done === true) {
        stop();
      }

      return result;
    } catch (error) {
      stop();
      throw error;
    }
  };

  const iterator: AsyncIteratorObject<T, Last | undefined, undefined> = {
    next: readNext,
    return: stopIteration,
    throw: (error: unknown) => {
      stop();

      return generator.throw(error);
    },
    [Symbol.asyncIterator]: () => iterator,
    [Symbol.asyncDispose]: async () => {
      await stopIteration();
    },
  };

  return iterator;
}
