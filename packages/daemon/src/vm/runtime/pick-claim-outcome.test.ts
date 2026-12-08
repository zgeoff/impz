import { expect, test } from 'bun:test';
import { pickClaimOutcome } from './pick-claim-outcome';

test.each([
  {
    name: 'a new boot ID that the ping reports too',
    facts: { seenBootId: 'boot-a', answeredBootId: 'boot-b', pingedBootId: 'boot-b' },
    expected: { kind: 'claimed', bootId: 'boot-b' },
  },
  {
    name: 'a guest that reported no boot ID before the claim',
    facts: { seenBootId: null, answeredBootId: 'boot-b', pingedBootId: 'boot-b' },
    expected: { kind: 'claimed', bootId: 'boot-b' },
  },
  {
    name: 'the old boot ID in the answer',
    facts: { seenBootId: 'boot-a', answeredBootId: 'boot-a', pingedBootId: 'boot-a' },
    expected: {
      kind: 'wrong-guest',
      detail: 'the agent kept boot ID boot-a after the new identity',
    },
  },
  {
    name: 'a ping with another boot ID than the answer',
    facts: { seenBootId: 'boot-a', answeredBootId: 'boot-b', pingedBootId: 'boot-c' },
    expected: {
      kind: 'wrong-guest',
      detail: 'the agent answered boot ID boot-b and then pinged boot-c',
    },
  },
  {
    name: 'an answer with no boot ID that the ping repeats',
    facts: { seenBootId: 'boot-a', answeredBootId: '', pingedBootId: '' },
    expected: {
      kind: 'wrong-guest',
      detail: 'the agent answered the new identity with no boot ID',
    },
  },
  {
    name: 'an answer with no boot ID from a guest that reported none before',
    facts: { seenBootId: null, answeredBootId: '', pingedBootId: '' },
    expected: {
      kind: 'wrong-guest',
      detail: 'the agent answered the new identity with no boot ID',
    },
  },
  {
    name: 'a ping with no boot ID',
    facts: { seenBootId: 'boot-a', answeredBootId: 'boot-b', pingedBootId: undefined },
    expected: {
      kind: 'wrong-guest',
      detail: 'the agent answered boot ID boot-b and then pinged no boot ID',
    },
  },
] as const)('#pickClaimOutcome answers $expected.kind for $name', (row) => {
  expect(pickClaimOutcome(row.facts)).toStrictEqual(row.expected);
});
