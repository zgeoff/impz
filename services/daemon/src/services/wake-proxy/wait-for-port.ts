import { createConnection } from 'node:net';
import type { StartTimer } from '../../platform/process/start-timer';

const RETRY_MS = 100;

interface PortWait {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly startTimer: StartTimer;

  // ends the wait early, as when the client that asked goes away
  readonly signal: AbortSignal;
}

// Waits for something to listen on the port, and returns whether it did in time.
export function waitForPort(wait: Readonly<PortWait>): Promise<boolean> {
  return new Promise((resolve) => {
    let isDone = false;
    let stopAttempt: (() => void) | null = null;

    const finish = (isListening: boolean): void => {
      if (isDone) {
        return;
      }

      isDone = true;

      cancelDeadline();
      stopAttempt?.();
      wait.signal.removeEventListener('abort', handleAbort);

      resolve(isListening);
    };

    const handleAbort = (): void => {
      finish(false);
    };

    const cancelDeadline = wait.startTimer(() => {
      finish(false);
    }, wait.timeoutMs);

    const attempt = (): void => {
      const socket = createConnection({ host: wait.host, port: wait.port });

      stopAttempt = () => {
        socket.destroy();
      };

      socket.once('connect', () => {
        finish(true);
      });

      socket.on('error', () => {
        if (!isDone) {
          stopAttempt = wait.startTimer(attempt, RETRY_MS);
        }
      });
    };

    wait.signal.addEventListener('abort', handleAbort);

    if (wait.signal.aborted) {
      finish(false);
    } else {
      attempt();
    }
  });
}
