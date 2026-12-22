import '@xterm/xterm/css/xterm.css';
import { useNavigate } from '@tanstack/react-router';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { ignoreRejection } from '@zgeoff/std';
import { useEffect, useRef, useState } from 'react';
import { P, match } from 'ts-pattern';
import { Button } from '../button/button';
import styles from './console-view.module.css';
import { pickFailureOutcome } from './pick-failure-outcome';
import { setupTerminalBridge } from './setup-terminal-bridge';
import type { TerminalEnd, TerminalSource } from './terminal-source';

interface ConsoleViewProps {
  // a new source reconnects, so a caller keeps it stable across renders
  readonly source: TerminalSource;

  // the title of the console; a new one does not reconnect
  readonly label: string;
}

export function ConsoleView(props: ConsoleViewProps) {
  const [attempt, setAttempt] = useState(0);

  // a new key mounts a fresh session, which connects again from the connecting status
  return (
    <ConsoleSession
      key={attempt}
      source={props.source}
      label={props.label}
      onReconnect={() => {
        setAttempt((previous) => previous + 1);
      }}
    />
  );
}

type Status =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'open' }
  | { readonly kind: 'ended'; readonly end: TerminalEnd };

interface ConsoleSessionProps {
  readonly source: TerminalSource;
  readonly label: string;
  readonly onReconnect: () => void;
}

function ConsoleSession(props: ConsoleSessionProps) {
  const container = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>({ kind: 'connecting' });
  const navigate = useNavigate();

  useEffect(() => {
    const element = container.current;

    if (element === null) {
      throw new Error('the console has no screen element');
    }

    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace',
      fontSize: 14,
      theme: { background: '#0d1117', foreground: '#e6edf3' },
    });

    const fit = new FitAddon();
    const abort = new AbortController();

    const cleanups: (() => void)[] = [];

    terminal.loadAddon(fit);
    terminal.open(element);
    fit.fit();
    terminal.focus();

    const observer = new ResizeObserver(() => {
      fit.fit();
    });

    observer.observe(element);

    const startConnection = async (): Promise<void> => {
      try {
        const size = { cols: terminal.cols, rows: terminal.rows };

        const connection = await props.source.open(size, abort.signal);

        cleanups.push(setupTerminalBridge(terminal, connection), connection.close);

        setStatus({ kind: 'open' });

        const end = await connection.ended;

        if (!abort.signal.aborted) {
          setStatus({ kind: 'ended', end });
        }
      } catch (error) {
        const outcome = pickFailureOutcome(error, abort.signal.aborted);

        if (outcome.kind === 'login') {
          await navigate({ to: '/login' });
        } else if (outcome.kind === 'show') {
          setStatus({ kind: 'ended', end: { kind: 'error', message: outcome.message } });
        }
      }
    };

    ignoreRejection(
      startConnection(),
      'startConnection shows its failure, and the router keeps the errors of a navigation',
    );

    return () => {
      abort.abort();
      observer.disconnect();

      for (const cleanup of cleanups) {
        cleanup();
      }

      terminal.dispose();
    };
  }, [props.source, navigate]);

  return (
    <div className={styles['console']}>
      <div className={styles['bar']}>
        <span>{`console on ${props.label}`}</span>
        <output className={styles['status']}>{formatStatus(status)}</output>
        {status.kind === 'ended' && <Button onClick={props.onReconnect}>Reconnect</Button>}
      </div>
      <div className={styles['screen']} ref={container} data-testid="console-screen" />
    </div>
  );
}

function formatStatus(status: Status): string {
  return match(status)
    .with({ kind: 'connecting' }, () => 'connecting…')
    .with({ kind: 'open' }, () => 'connected')
    .with(
      { kind: 'ended', end: { kind: 'error' } },
      (ended) => `disconnected: ${ended.end.message}`,
    )
    .with(
      { kind: 'ended', end: { kind: 'exit', signal: null } },
      (ended) => `exited with code ${String(ended.end.code)}`,
    )
    .with(
      { kind: 'ended', end: { kind: 'exit', signal: P.string } },
      (ended) => `ended by ${ended.end.signal}`,
    )
    .exhaustive();
}
