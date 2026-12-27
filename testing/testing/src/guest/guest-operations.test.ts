import { expect, test } from 'bun:test';
import { listAgentFixtures } from '@impz/shared/test-utils/list-agent-fixtures';
import { GUEST_OPERATIONS } from './guest-operations';

test('it handles every request in the guest agent contract', () => {
  const requests = listAgentFixtures('host/requests');

  expect(requests).toStrictEqual([...GUEST_OPERATIONS]);
});
