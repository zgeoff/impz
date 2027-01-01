import { Transform } from 'node:stream';
import type { TestDialHandler } from '../../types';

// a server that reads until the client's EOF, sends its answer to all of it, and ends
export function buildStubDialHandler(answer: (asked: string) => string): TestDialHandler {
  return () => {
    const asked: Uint8Array[] = [];

    return new Transform({
      transform: (chunk: Uint8Array, _encoding, done) => {
        asked.push(chunk);

        done();
      },
      flush: (done) => {
        done(null, answer(Buffer.concat(asked).toString()));
      },
    });
  };
}
