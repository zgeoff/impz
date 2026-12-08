import { createConnection } from 'node:net';
import { requireSocket } from '../../files/write-regular-file';
import type { AgentDial } from '../../imps-contract/agent-dial';
import { AgentDialError } from '../../imps-contract/agent-dial-error';
import type { AgentDialStage } from '../../imps-contract/agent-dial-error';
import type { VmPaths } from '../../storage/vm-paths';

// A caller bounds its own wait, so this only frees a handshake that nobody waits for.
const HANDSHAKE_CAP_MS = 10_000;

// Firecracker's vsock multiplexer: the host connects to the guest's socket file, asks for a guest
// port with CONNECT, and the stream carries the guest's bytes once it answers OK.
export function createVsockDial(paths: Readonly<Pick<VmPaths, 'vsockSocket'>>): AgentDial {
  return {
    connect: (port, signal) =>
      new Promise((resolve, reject) => {
        const vsockPath = paths.vsockSocket;

        if (signal?.aborted === true) {
          throw new AgentDialError('vsock handshake abandoned', 'connecting', 0);
        }

        requireSocket(vsockPath);

        const socket = createConnection({ path: vsockPath });
        let line = '';
        const startedMs = performance.now();
        let stage: AgentDialStage = 'connecting';

        const fail = (reason: string, cause?: unknown): AgentDialError =>
          new AgentDialError(reason, stage, Math.round(performance.now() - startedMs), cause);

        const timer = setTimeout(() => {
          socket.destroy();

          reject(fail('vsock handshake timed out'));
        }, HANDSHAKE_CAP_MS);

        const onAbort = (): void => {
          clearTimeout(timer);

          socket.destroy();

          reject(fail('vsock handshake abandoned'));
        };

        signal?.addEventListener('abort', onAbort, { once: true });

        const onData = (chunk: Uint8Array): void => {
          const newline = chunk.indexOf(10);

          if (newline === -1) {
            line += new TextDecoder().decode(chunk);

            return;
          }

          line += new TextDecoder().decode(chunk.subarray(0, newline));

          socket.off('data', onData);
          socket.pause();

          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);

          if (!line.startsWith('OK ')) {
            socket.destroy();

            reject(fail(`vsock handshake refused: ${JSON.stringify(line)}`));

            return;
          }

          // the guest's bytes that arrived with the answer belong to the stream
          socket.removeAllListeners('error');
          socket.removeAllListeners('close');
          socket.on('error', () => {});

          if (newline + 1 < chunk.byteLength) {
            socket.unshift(chunk.subarray(newline + 1));
          }

          resolve(socket);
        };

        socket.on('data', onData);

        socket.once('connect', () => {
          stage = 'awaiting-ok';

          socket.write(`CONNECT ${String(port)}\n`);
        });

        socket.once('error', (error) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(fail(error.message, error));
        });

        socket.once('close', () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(fail('vsock closed during the handshake'));
        });
      }),
  };
}
