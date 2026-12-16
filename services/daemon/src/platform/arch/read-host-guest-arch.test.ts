import { expect, test } from 'bun:test';
import { readHostGuestArch } from './read-host-guest-arch';

test('#readHostGuestArch names the architecture of the machine this test runs on', () => {
  expect(readHostGuestArch()).toBeOneOf(['x86_64', 'arm64']);
});
