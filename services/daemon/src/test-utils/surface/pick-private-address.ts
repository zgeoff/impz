import type { networkInterfaces } from 'node:os';

// A private IPv4 address of this host for a server that takes a peer's call, one on the loopback
// device first, so a request from this host to it comes from the same address. impd takes a peer
// only from a tailnet address or one in IMP_MOVE_TEST_CIDR, and 127.0.0.1 is neither.
export function pickPrivateAddress(interfaces: ReturnType<typeof networkInterfaces>): string {
  const addresses = Object.values(interfaces)
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && isPrivate(entry.address))
    .toSorted((first, second) => Number(second.internal) - Number(first.internal));

  const picked = addresses[0]?.address;

  if (picked === undefined) {
    throw new Error('this host has no private IPv4 address to listen on for peers');
  }

  return picked;
}

function isPrivate(candidate: string): boolean {
  const [first = 0, second = 0] = candidate.split('.').map(Number);

  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}
