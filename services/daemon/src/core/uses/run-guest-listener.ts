import { ignoreRejection } from '@zgeoff/std';

export const MAX_RELAYS_PER_FORWARD = 64;

interface GuestListener {
  readonly connections: () => AsyncIterable<number>;
}

interface GuestListenerHandlers {
  readonly deliver: (id: number) => Promise<void>;
  readonly refuse: (id: number) => Promise<void>;
  readonly isFull: () => boolean;
}

export async function runGuestListener(
  listener: GuestListener,
  handlers: GuestListenerHandlers,
): Promise<void> {
  for await (const id of listener.connections()) {
    const handling = handlers.isFull() ? handlers.refuse(id) : handlers.deliver(id);

    ignoreRejection(handling, 'each handler closes its guest client on a failure');
  }
}
