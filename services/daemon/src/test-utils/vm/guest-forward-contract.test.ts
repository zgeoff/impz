import { onTestFinished, test } from 'bun:test';
import { text } from 'node:stream/consumers';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { buildStubReplyServer } from './build-stub-reply-server';
import { COUNT_PORT, GUEST_FORWARD_CONTRACT } from './guest-forward-contract';

// the stand-in guest, with one server in the imp
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    guest: {
      dial: (dial) => {
        if (dial.port !== COUNT_PORT) {
          throw new Error(`dial tcp 127.0.0.1:${String(dial.port)}: connection refused`);
        }

        return buildStubReplyServer((asked) => `got ${String(asked.length)} bytes\n`);
      },
    },
  });

  await harness.createTestImage('ubuntu');
  await harness.impd.imps.createImp({ name: 'box' });

  const guest = await harness.startGuest('box');

  return {
    url: harness.url,
    sendFromImp: async (port: number, body: string) => {
      const stream = await guest.connect(port);

      stream.end(body);

      return text(stream);
    },
  };
}

test.each(GUEST_FORWARD_CONTRACT)('it $title', async (row) => {
  const ctx = await setupTest();

  await row.check({ url: ctx.url, token: TEST_TOKEN, name: 'box', sendFromImp: ctx.sendFromImp });
});
