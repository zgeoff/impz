import { test } from 'bun:test';
import { checkNetworkReplay } from '../../test-utils/drivers/check-network-replay';
import { probeUnshare } from '../../test-utils/drivers/probe-unshare';

test.skipIf(!probeUnshare(['nft', 'list', 'ruleset']))(
  'it restores isolation and keeps the replacement after a kill before each Linux device change',
  async () => {
    await checkNetworkReplay('linux', 'before');
  },
);

test.skipIf(!probeUnshare(['nft', 'list', 'ruleset']))(
  'it restores isolation and keeps the replacement after a kill after each Linux device change',
  async () => {
    await checkNetworkReplay('linux', 'after');
  },
);
