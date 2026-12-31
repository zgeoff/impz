import type { TunnelListener } from './types';

interface ListenerHandlers {
  readonly deliver: (id: number) => Promise<void>;
  readonly refuse: (id: number) => Promise<void>;
  readonly isFull: () => boolean;
}

export interface TunnelChannels {
  readonly createAckSender: (
    isOpen: () => boolean,
    sendAck: (bytes: number) => void,
  ) => {
    readonly countReceived: (bytes: number) => number;
    readonly sendAcks: (waitForDrain: () => Promise<void>) => void;
  };
  readonly createAckWindow: (
    bytes: number,
    isOpen: () => boolean,
  ) => {
    readonly countSent: (bytes: number) => void;
    readonly countAcked: (bytes: number) => void;
    readonly waitForRoom: () => Promise<void>;
    readonly stop: () => void;
  };
  readonly createCountedLimit: (max: number) => {
    readonly tryClaim: (id: string) => (() => void) | null;
    readonly isFull: (id: string) => boolean;
  };
  readonly runGuestListener: (
    listener: TunnelListener,
    handlers: ListenerHandlers,
  ) => Promise<void>;
  readonly maxRelays: number;
}
