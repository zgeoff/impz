import { expect, test } from 'bun:test';
import { requireGuestArch } from './require-guest-arch';

test('#requireGuestArch passes a part built for the host architecture', () => {
  expect(() => {
    requireGuestArch('kernel /k', 'arm64', 'arm64');
  }).not.toThrow();
});

test.each([
  ['x86_64', 'arm64'],
  ['arm64', 'x86_64'],
] as const)('#requireGuestArch refuses a %s part on a %s host and names both', (found, host) => {
  expect(() => {
    requireGuestArch('image base', found, host);
  }).toThrowWithMessage(Error, `image base is for ${found}, and this host boots ${host} guests`);
});
