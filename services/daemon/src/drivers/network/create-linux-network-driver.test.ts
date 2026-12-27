import { test } from 'bun:test';
import { checkNetworkReplay } from '../../test-utils/host-net/check-network-replay';

test.each(['before', 'after'] as const)(
  'it restores isolation and keeps the replacement after a kill %s each device change',
  async (moment) => {
    await checkNetworkReplay('stub', moment);
  },
);
