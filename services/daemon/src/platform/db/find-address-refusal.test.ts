import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { findAddressRefusal, formatAddressRefusal } from './find-address-refusal';
import type { AddressedImp } from './find-address-refusal';

interface AddressCase {
  readonly title: string;
  readonly claim: AddressedImp;
  readonly present: readonly AddressedImp[];
}

test.each<AddressCase & { readonly message: string }>([
  {
    title: 'a service address that an imp holds',
    claim: { project: null, name: 'shop', servicePorts: { web: 3000 } },
    present: [{ project: null, name: 'web--shop', servicePorts: {} }],
    message:
      'service web of imp shop would share the address web--shop with imp web--shop; choose another service or imp name',
  },
  {
    title: 'a service address that an imp in a project holds',
    claim: { project: null, name: 'shop', servicePorts: { web: 3000 } },
    present: [{ project: 'shop', name: 'web', servicePorts: {} }],
    message:
      'service web of imp shop would share the address web--shop with imp shop/web; choose another service or imp name',
  },
  {
    title: 'an imp address that a service holds',
    claim: { project: 'shop', name: 'web', servicePorts: {} },
    present: [{ project: null, name: 'shop', servicePorts: { web: 3000 } }],
    message:
      'imp shop/web would share the address web--shop with service web of imp shop; choose another imp name',
  },
  {
    title: 'a service address that a service of another imp holds',
    claim: { project: null, name: 'b--c', servicePorts: { api: 3000 } },
    present: [{ project: null, name: 'c', servicePorts: { 'api--b': 3000 } }],
    message:
      'service api of imp b--c would share the address api--b--c with service api--b of imp c; choose another service or imp name',
  },
  {
    title: 'a service address of 64 characters',
    claim: { project: 'demo', name: 'shop', servicePorts: { ['w'.repeat(52)]: 3000 } },
    present: [],
    message: `service ${'w'.repeat(52)} of imp demo/shop would be served at ${'w'.repeat(52)}--shop--demo, which has 64 characters where an address allows 63; give the service a name of 51 characters or fewer, or the imp a shorter name`,
  },
  {
    title: 'a service address that reads as an encoded name',
    claim: { project: null, name: 'shop', servicePorts: { xn: 3000 } },
    present: [],
    message:
      'service xn of imp shop would be served at xn--shop, and xn-- opens an encoded international name; choose another service name',
  },
  {
    title: 'a service of an imp whose own address leaves no room',
    claim: { project: 'p'.repeat(30), name: 'n'.repeat(31), servicePorts: { ab: 3000 } },
    present: [],
    message: `service ab of imp ${'p'.repeat(30)}/${'n'.repeat(31)} would be served at ab--${'n'.repeat(31)}--${'p'.repeat(30)}, which has 67 characters where an address allows 63; give the imp a shorter name`,
  },
])('it refuses $title and says how to fix it', (row) => {
  const refusal = findAddressRefusal(row.claim, row.present);

  invariant(refusal);

  expect(formatAddressRefusal(row.claim, refusal)).toStrictEqual(row.message);
});

test.each<AddressCase>([
  {
    title: 'an imp whose own name is an encoded international one',
    claim: { project: null, name: 'xn--bcher-kva', servicePorts: { web: 3000 } },
    present: [],
  },
  {
    title: 'a service address of 63 characters',
    claim: { project: 'demo', name: 'shop', servicePorts: { ['w'.repeat(51)]: 3000 } },
    present: [],
  },
  {
    title: 'the addresses the imp itself holds',
    claim: { id: 'i1', project: null, name: 'shop', servicePorts: { web: 3000 } },
    present: [{ id: 'i1', project: null, name: 'shop', servicePorts: { web: 3000 } }],
  },
  {
    title: 'a service name that another imp uses',
    claim: { id: 'i1', project: null, name: 'shop', servicePorts: { web: 3000 } },
    present: [{ id: 'i2', project: null, name: 'blog', servicePorts: { web: 3000 } }],
  },
])('it allows $title', (row) => {
  expect(findAddressRefusal(row.claim, row.present)).toBeNull();
});
