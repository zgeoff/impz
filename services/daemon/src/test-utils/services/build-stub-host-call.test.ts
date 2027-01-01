import { expect, test } from 'bun:test';
import { buildMockPrincipal } from './build-mock-principal';
import { buildStubHostCall } from './build-stub-host-call';

test('it carries the principal and the signal of its caller', () => {
  const principal = buildMockPrincipal();

  const signal = new AbortController().signal;

  const call = buildStubHostCall(principal, signal);

  expect([call.caller.principal, call.caller.ended, call.signal]).toStrictEqual([
    principal,
    signal,
    signal,
  ]);
});

test('it refuses a handler that asks it for a decision', () => {
  const call = buildStubHostCall(buildMockPrincipal());

  expect(() => call.caller.access.isHostManager(0)).toThrow(
    'This call decides nothing about an imp or the host.',
  );
});
