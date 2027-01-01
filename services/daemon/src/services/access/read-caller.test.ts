import { expect, mock, test } from 'bun:test';
import { readRequestFacts } from '../../api/read-request-facts';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { readCaller } from './read-caller';

test('it asks only the ways in for the listener', async () => {
  const api = mock(() => Promise.resolve({ kind: 'absent' } as const));
  const principal = buildMockPrincipal({ kind: 'service' });
  const service = mock(() => Promise.resolve({ kind: 'principal', principal } as const));

  const request = readRequestFacts(new Request('https://imp.test/mcp'), {
    listener: 'public',
    peerAddress: null,
    takesCookies: false,
  });

  const answer = await readCaller(request, [
    { on: ['api'], authenticate: api },
    { on: ['public'], authenticate: service },
  ]);

  expect({
    answer,
    apiCalls: api.mock.calls.length,
    serviceCalls: service.mock.calls.length,
  }).toStrictEqual({ answer: { kind: 'principal', principal }, apiCalls: 0, serviceCalls: 1 });
});

test('it never tries a way in after a bearer refusal', async () => {
  const refusal = { kind: 'refused', message: 'the bearer token is unknown or revoked' } as const;
  const bearer = mock(() => Promise.resolve(refusal));
  const fallback = mock(() => Promise.resolve({ kind: 'absent' } as const));

  const request = readRequestFacts(new Request('https://imp.test/rpc'), {
    listener: 'api',
    peerAddress: null,
    takesCookies: false,
  });

  const answer = await readCaller(request, [
    { on: ['api'], authenticate: bearer },
    { on: ['api'], authenticate: fallback },
  ]);

  expect({ answer, fallbackCalls: fallback.mock.calls.length }).toStrictEqual({
    answer: refusal,
    fallbackCalls: 0,
  });
});

test('it trusts an in-process caller before asking any way in', async () => {
  const principal = buildMockPrincipal({ kind: 'oauth' });
  const bearer = mock(() => Promise.resolve({ kind: 'absent' } as const));

  const request = readRequestFacts(new Request('https://imp.test/rpc'), {
    listener: 'api',
    peerAddress: null,
    takesCookies: false,
    inProcess: { principal, ended: new AbortController().signal },
  });

  const answer = await readCaller(request, [{ on: ['api'], authenticate: bearer }]);

  expect({ answer, bearerCalls: bearer.mock.calls.length }).toStrictEqual({
    answer: { kind: 'principal', principal },
    bearerCalls: 0,
  });
});

test('it moves on from an absent answer to the next way in', async () => {
  const absent = mock(() => Promise.resolve({ kind: 'absent' } as const));
  const refused = mock(() => Promise.resolve({ kind: 'refused', message: 'no' } as const));
  const unasked = mock(() => Promise.resolve({ kind: 'absent' } as const));

  const request = readRequestFacts(new Request('http://imp:7070/'), {
    listener: 'api',
    peerAddress: null,
    takesCookies: false,
  });

  const answer = await readCaller(request, [
    { on: ['api'], authenticate: absent },
    { on: ['api'], authenticate: refused },
    { on: ['api'], authenticate: unasked },
  ]);

  expect({
    answer,
    absent: absent.mock.calls.length,
    refused: refused.mock.calls.length,
    unasked: unasked.mock.calls.length,
  }).toStrictEqual({
    answer: { kind: 'refused', message: 'no' },
    absent: 1,
    refused: 1,
    unasked: 0,
  });
});
