import { onTestFinished } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentProtocol } from 'ssh2';
import type { ParsedKey } from 'ssh2';

// An ssh-agent that holds one key and answers OpenSSH's agent protocol: the list of its keys, and
// a signature with its key.
export async function startStubKeyAgent(key: ParsedKey): Promise<{ readonly path: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'imp-agent-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const path = join(directory, 'agent.sock');

  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    const protocol = new AgentProtocol(false);

    sockets.add(socket);

    protocol.on('identities', (request) => {
      protocol.getIdentitiesReply(request, [key]);
    });

    protocol.on('sign', (request, _publicKey, data) => {
      const signature = key.sign(data);

      if (signature instanceof Error) {
        protocol.failureReply(request);
      } else {
        protocol.signReply(request, signature);
      }
    });

    socket.on('error', () => {});
    socket.pipe(protocol).pipe(socket);
  });

  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });

  // a server's close waits for its open connections, so each one ends first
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

  return { path };
}
