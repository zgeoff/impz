import { expect, test } from 'bun:test';
import { isSendCallAllowed } from './is-send-call-allowed';

test.each([
  { phase: 'open', outcome: null, call: 'fetch', isAllowed: true },
  { phase: 'open', outcome: null, call: 'accept', isAllowed: false },
  { phase: 'open', outcome: null, call: 'abort', isAllowed: true },
  { phase: 'open', outcome: null, call: 'ask', isAllowed: false },
  { phase: 'open', outcome: null, call: 'done', isAllowed: false },
  { phase: 'fetched', outcome: null, call: 'fetch', isAllowed: false },
  { phase: 'fetched', outcome: null, call: 'accept', isAllowed: true },
  { phase: 'fetched', outcome: null, call: 'abort', isAllowed: true },
  { phase: 'fetched', outcome: null, call: 'ask', isAllowed: true },
  { phase: 'fetched', outcome: null, call: 'done', isAllowed: false },
  { phase: 'accepted', outcome: 'moved', call: 'fetch', isAllowed: false },
  { phase: 'accepted', outcome: 'moved', call: 'accept', isAllowed: false },
  { phase: 'accepted', outcome: 'moved', call: 'abort', isAllowed: false },
  { phase: 'accepted', outcome: 'moved', call: 'ask', isAllowed: true },
  { phase: 'accepted', outcome: 'moved', call: 'done', isAllowed: false },
  { phase: 'committed', outcome: 'moved', call: 'fetch', isAllowed: false },
  { phase: 'committed', outcome: 'moved', call: 'accept', isAllowed: false },
  { phase: 'committed', outcome: 'moved', call: 'abort', isAllowed: false },
  { phase: 'committed', outcome: 'moved', call: 'ask', isAllowed: true },
  { phase: 'committed', outcome: 'moved', call: 'done', isAllowed: true },
  { phase: 'open', outcome: 'aborted', call: 'fetch', isAllowed: false },
  { phase: 'open', outcome: 'aborted', call: 'accept', isAllowed: false },
  { phase: 'open', outcome: 'aborted', call: 'abort', isAllowed: false },
  { phase: 'open', outcome: 'aborted', call: 'ask', isAllowed: true },
  { phase: 'open', outcome: 'aborted', call: 'done', isAllowed: false },
  { phase: 'fetched', outcome: 'aborted', call: 'fetch', isAllowed: false },
  { phase: 'fetched', outcome: 'aborted', call: 'accept', isAllowed: false },
  { phase: 'fetched', outcome: 'aborted', call: 'abort', isAllowed: false },
  { phase: 'fetched', outcome: 'aborted', call: 'ask', isAllowed: true },
  { phase: 'fetched', outcome: 'aborted', call: 'done', isAllowed: false },
] as const)('it answers $isAllowed for a $call in phase $phase with outcome $outcome', (row) => {
  expect(isSendCallAllowed(row.phase, row.outcome, row.call)).toBe(row.isAllowed);
});
