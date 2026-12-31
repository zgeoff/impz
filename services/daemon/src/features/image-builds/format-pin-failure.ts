import type { Pin } from './types';

const PULL_DENIED = /pull access denied|repository does not exist/v;

export function formatPinFailure(message: string, pins: readonly Pin[]): string {
  if (pins.length === 0 || !PULL_DENIED.test(message)) {
    return message;
  }

  const pinned = pins.map((entry) => `${entry.use} ${entry.ref} as ${entry.pin}`).join(', ');

  return `${message}\nimpd pinned ${pinned}. On the containerd image store a retag of a multi-platform image cannot be pinned: build FROM its original repository, such as busybox:1.37, instead of the retag.`;
}
