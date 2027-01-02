import { expect, test } from 'bun:test';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { recordSecurityEvent } from './record-security-event';

test('it logs the reason of a success that has one', () => {
  const logs = captureImpdLogs();

  recordSecurityEvent(buildImpdLog('oauth'), {
    kind: 'token_exchange',
    outcome: 'succeeded',
    reason: 'replaced_token',
    path: '/oauth2/token',
    requester: { socketAddress: null, connectingIP: null, userAgent: null },
  });

  expect(logs).toStrictEqual([
    'INFO impd.oauth token_exchange succeeded (replaced_token) at /oauth2/token for -',
  ]);
});

test('it logs a success that has no reason without one', () => {
  const logs = captureImpdLogs();

  recordSecurityEvent(buildImpdLog('oauth'), {
    kind: 'token_exchange',
    outcome: 'succeeded',
    path: '/oauth2/token',
    requester: { socketAddress: null, connectingIP: null, userAgent: null },
  });

  expect(logs).toStrictEqual(['INFO impd.oauth token_exchange succeeded at /oauth2/token for -']);
});
