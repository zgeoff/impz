import { expect } from 'bun:test';
import { openForwardTunnel, openReverseForward } from '@impz/client';
import type { ForwardTunnelEnd, ReverseForward, ReverseGuest } from '@impz/client';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';

// An imp that runs, where a server on COUNT_PORT reads a request to its end and answers
// `got <n> bytes`.
export interface ForwardContractGuest {
  readonly url: string;
  readonly token: string;
  readonly name: string;

  // a process in the imp that connects to a port, sends the text, ends its side and reads to the end
  readonly sendFromImp: (port: number, body: string) => Promise<string>;
}

export interface GuestForwardContractCase {
  readonly title: string;
  readonly check: (guest: ForwardContractGuest) => Promise<void>;
}

export const COUNT_PORT = 9002;

// How the guest agent dials and listens, as a client of impd sees it. The same cases run on a real
// VM and on the stand-in guest, so the stand-in can't behave as no agent does.
export const GUEST_FORWARD_CONTRACT: readonly GuestForwardContractCase[] = [
  {
    title: 'carries a request that half-closes to a server in the imp, and the reply back',
    check: async (guest) => {
      const result = await sendToImp(guest, COUNT_PORT, 'hello');

      expect(result).toStrictEqual({ reply: 'got 5 bytes\n', end: { kind: 'done' } });
    },
  },
  {
    title: 'refuses a dial to a port that nothing listens on',
    check: async (guest) => {
      const result = await sendToImp(guest, 9, 'hello');

      expect(result).toMatchObject({ reply: '', end: { kind: 'failed', code: 'DIAL_FAILED' } });
    },
  },
  {
    title: 'listens at a free port above 1023 when asked for port 0, and relays a process to it',
    check: async (guest) => {
      const forward = openEcho(guest, { network: 'tcp', port: 0 });

      try {
        const listening = await forward.listening;

        invariant(listening.port !== null);

        const reply = await guest.sendFromImp(listening.port, 'ping');

        expect(listening.port).toBeGreaterThan(1023);
        expect(reply).toBe('ping');
      } finally {
        forward.stop();
      }
    },
  },
  {
    title: 'answers a listen at a socket path with that path',
    check: async (guest) => {
      const forward = openEcho(guest, { network: 'unix', path: '/tmp/contract.sock' });

      try {
        const listening = await forward.listening;

        expect(listening).toStrictEqual({ path: '/tmp/contract.sock', port: null });
      } finally {
        forward.stop();
      }
    },
  },
  {
    title: 'refuses a second listen on a port, and gives the port again once the first one ends',
    check: async (guest) => {
      const first = openEcho(guest, { network: 'tcp', port: 4000 });

      try {
        await first.listening;

        const second = await openEcho(guest, { network: 'tcp', port: 4000 }).ended;

        expect(second).toStrictEqual({
          kind: 'failed',
          code: 'LISTEN_FAILED',
          message: expect.toInclude('listen on 127.0.0.1:4000: address already in use'),
        });
      } finally {
        first.stop();
      }

      // the agent frees the port after it reads the close
      await waitFor(async () => {
        const again = openEcho(guest, { network: 'tcp', port: 4000 });

        try {
          const listening = await again.listening;

          expect(listening).toStrictEqual({ path: null, port: 4000 });
        } finally {
          again.stop();
        }
      });
    },
  },
  {
    title: 'refuses a listen on a port that needs root',
    check: async (guest) => {
      const end = await openEcho(guest, { network: 'tcp', port: 80 }).ended;

      expect(end).toStrictEqual({
        kind: 'failed',
        code: 'LISTEN_FAILED',
        message: expect.toInclude('port 80 needs root in the imp; pick a port above 1023'),
      });
    },
  },
  {
    title: 'refuses a listen among the agent’s own sockets',
    check: async (guest) => {
      const end = await openEcho(guest, { network: 'unix', path: '/run/imp/x.sock' }).ended;

      expect(end).toStrictEqual({
        kind: 'failed',
        code: 'BAD_REQUEST',
        message: expect.toInclude("leads to the agent's own sockets"),
      });
    },
  },
];

function sendToImp(
  guest: ForwardContractGuest,
  port: number,
  body: string,
): Promise<{ readonly reply: string; readonly end: ForwardTunnelEnd }> {
  const decoder = new TextDecoder();

  const received = { reply: '' };

  return new Promise((resolve) => {
    const tunnel = openForwardTunnel({
      baseUrl: guest.url,
      token: guest.token,
      name: guest.name,
      port,
      connect: openWebSocket,
      onOpened: () => {
        tunnel.send(new TextEncoder().encode(body));
        tunnel.sendEof();
      },
      onData: (data) => {
        received.reply += decoder.decode(data, { stream: true });
      },
      onEof: () => {},
      onEnd: (end) => {
        resolve({ reply: received.reply, end });
      },
    });
  });
}

// a reverse forward whose local end sends back what it reads
function openEcho(guest: ForwardContractGuest, listen: ReverseGuest): ReverseForward {
  return openReverseForward({
    baseUrl: guest.url,
    token: guest.token,
    name: guest.name,
    guest: listen,
    connect: openWebSocket,
    onConnection: (accept) => {
      const relay = accept({
        onData: (data) => {
          relay.send(data);
        },
        onEof: () => {
          relay.sendEof();
        },
        onClose: () => {},
      });
    },
  });
}

function openWebSocket(url: string, headers: Readonly<Record<string, string>>): WebSocket {
  return new WebSocket(url, { headers: { ...headers } });
}
