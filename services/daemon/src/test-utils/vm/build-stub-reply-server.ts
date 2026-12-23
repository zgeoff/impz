import { Transform } from 'node:stream';

// A server in an imp that reads a request to its end, then answers it and closes, as an HTTP/1.0
// server does. A test hands it to the stand-in guest as the server's side of a dial.
export function buildStubReplyServer(answer: (asked: string) => string): Transform {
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
}
