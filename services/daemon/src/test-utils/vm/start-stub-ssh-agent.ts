import { onTestFinished } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface StubSshAgentOptions {
  readonly mode: 'answer' | 'hold';
}

export async function startStubSshAgent(options: Readonly<StubSshAgentOptions>) {
  const directory = await mkdtemp(join(tmpdir(), 'imp-agent-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const path = join(directory, 'agent.sock');

  const sockets = new Set<Socket>();

  const counts = { failedConnections: 0 };

  const server = createServer((socket) => {
    sockets.add(socket);

    // a real ssh-agent outlives a client that hangs up before its answer;
    // without a listener, the EPIPE of that answer fails the test run
    socket.on('error', () => {});

    socket.once('close', (hadError: boolean) => {
      sockets.delete(socket);

      if (hadError) {
        counts.failedConnections += 1;
      }
    });

    if (options.mode === 'answer') {
      socket.on('data', (data: Buffer) => {
        socket.write(`agent:${data.toString()}`);
      });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });

  // A server's close waits for its open connections, so each held one ends first.
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });

        for (const socket of sockets) {
          socket.destroy();
        }
      }),
  );

  return {
    path,
    get failedConnections(): number {
      return counts.failedConnections;
    },
  };
}
