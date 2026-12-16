import { expect, test } from 'bun:test';
import { pickPrivateAddress } from './pick-private-address';

test.each([
  ['10.0.0.0/8', '10.4.5.6'],
  ['172.16.0.0/12', '172.31.0.9'],
  ['192.168.0.0/16', '192.168.7.1'],
])('it picks an address in %s', (_range, address) => {
  const picked = pickPrivateAddress({
    eth0: [
      {
        address,
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '02:00:00:00:00:01',
        internal: false,
        cidr: `${address}/24`,
      },
    ],
  });

  expect(picked).toBe(address);
});

test('it picks an internal private address before an external one', () => {
  const picked = pickPrivateAddress({
    eth0: [
      {
        address: '172.20.0.5',
        netmask: '255.255.0.0',
        family: 'IPv4',
        mac: '02:00:00:00:00:01',
        internal: false,
        cidr: '172.20.0.5/16',
      },
    ],
    lo: [
      {
        address: '10.255.255.254',
        netmask: '255.255.255.255',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: true,
        cidr: '10.255.255.254/32',
      },
    ],
  });

  expect(picked).toBe('10.255.255.254');
});

test('it refuses a host with only loopback, public and tailnet addresses', () => {
  expect(() =>
    pickPrivateAddress({
      lo: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
      eth0: [
        {
          address: '203.0.113.4',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '02:00:00:00:00:01',
          internal: false,
          cidr: '203.0.113.4/24',
        },
        {
          address: '172.32.0.1',
          netmask: '255.255.0.0',
          family: 'IPv4',
          mac: '02:00:00:00:00:01',
          internal: false,
          cidr: '172.32.0.1/16',
        },
      ],
      tailscale0: [
        {
          address: '100.67.0.1',
          netmask: '255.255.255.255',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '100.67.0.1/32',
        },
      ],
    }),
  ).toThrow('this host has no private IPv4 address to listen on for peers');
});
