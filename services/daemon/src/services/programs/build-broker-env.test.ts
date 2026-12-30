import { expect, test } from 'bun:test';
import { buildBrokerEnv, isBrokerRequired } from './build-broker-env';

test.each([
  [false, undefined],
  [false, []],
  [true, ['broker' as const]],
])('#isBrokerRequired returns %p for %p', (expected, requirements) => {
  expect(isBrokerRequired(requirements)).toBe(expected);
});

test('#buildBrokerEnv combines the broker and caller variables for a required start', () => {
  const broker = ['HTTPS_PROXY=http://10.66.0.1:7081', 'SSL_CERT_FILE=/etc/imp/broker-ca.pem'];

  expect(buildBrokerEnv({ kind: 'ready', env: broker }, ['TERM=xterm'], true)).toStrictEqual([
    ...broker,
    'TERM=xterm',
  ]);
});

test('#buildBrokerEnv refuses a required start on an imp with no grant', () => {
  expect(buildBrokerEnv({ kind: 'ungranted' }, [], true)).toMatchObject({
    code: 'PRECONDITION_FAILED',
    message:
      'the broker is not ready for this exec: the imp has no grant, so impd sets no broker variables',
    data: {
      reason: 'broker_not_ready',
      detail: 'the imp has no grant, so impd sets no broker variables',
    },
  });
});

test('#buildBrokerEnv refuses a required start without the broker CA bundle in this boot', () => {
  expect(buildBrokerEnv({ kind: 'untrusted', detail: 'exited 127' }, [], true)).toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: 'the broker CA bundle is not in this boot of the guest: exited 127',
    },
  });
});

test('#buildBrokerEnv refuses a required start when the grant variables lack the proxy', () => {
  const env = ['SSL_CERT_FILE=/etc/imp/broker-ca.pem'];

  expect(buildBrokerEnv({ kind: 'ready', env }, [], true)).toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { reason: 'broker_not_ready', detail: 'impd built no HTTPS_PROXY for this exec' },
  });
});

test('#buildBrokerEnv refuses a required start that replaces a broker variable', () => {
  const broker = ['HTTPS_PROXY=http://10.66.0.1:7081', 'SSL_CERT_FILE=/etc/imp/broker-ca.pem'];

  expect(buildBrokerEnv({ kind: 'ready', env: broker }, ['HTTPS_PROXY='], true)).toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: "the exec's env sets HTTPS_PROXY, which the broker sets",
    },
  });
});
