import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { requireFreeName } from './require-free-name';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack).then((ctx) =>
    Object.assign(ctx, {
      https: {
        domain: 'imp.example.com',
        apiHost: 'dash.imp.example.com',
        httpsPort: 443,
        public: null,
      },
    }),
  );
}

test('it refuses an imp named like the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName(ctx.https, 'dash');
  }).toThrow(
    "imp name dash is taken: dash.imp.example.com serves impd's API and dashboard (IMP_API_HOST), so an imp served at dash would share its host; choose another name",
  );
});

test('it refuses a service whose address is the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName({ ...ctx.https, apiHost: 'web--shop.imp.example.com' }, 'shop', null, {
      web: 3000,
    });
  }).toThrow(
    "service web of imp shop cannot have an address: web--shop.imp.example.com serves impd's API and dashboard (IMP_API_HOST); choose another service or imp name",
  );
});

test('it allows any other name', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName(ctx.https, 'dev');
  }).not.toThrow();
});

test('it allows every name when the API is on the bare domain', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName({ ...ctx.https, apiHost: ctx.https.domain }, 'dash');
  }).not.toThrow();
});

test('it allows every name when HTTPS is off', () => {
  expect(() => {
    requireFreeName(null, 'dash');
  }).not.toThrow();
});

test('it refuses an imp in a project whose host label is the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName({ ...ctx.https, apiHost: 'dash--shop.imp.example.com' }, 'dash', 'shop');
  }).toThrow('so an imp served at dash--shop would share its host; choose another name');
});

test('it allows an imp in a project whose name alone is the label of the API host', async () => {
  const ctx = await setupTest();

  expect(() => {
    requireFreeName(ctx.https, 'dash', 'shop');
  }).not.toThrow();
});
