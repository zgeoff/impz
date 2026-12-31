import { ignoreRejection } from '@zgeoff/std';
import type { After } from '../after';
import {
  createOutputCollector,
  formatCappedText,
  getHeadEnd,
  getTailStart,
} from './create-output-collector';
import type { OutputCollector } from './create-output-collector';
import type { CappedRunResult } from './run-capped';

const RETAINED_BYTES = 1024 * 1024;
const RETENTION_MS = 10 * 60 * 1000;
const MAX_COMMANDS = 96;
const MAX_PER_OWNER = 64;

interface Command {
  readonly id: string;
  readonly owner: string;
  readonly imp: string;
  impID?: string;
  readonly abort: AbortController;
  readonly output: OutputCollector;
  readonly done: Promise<void>;
  readonly forget: () => void;
  cursor: number;
  status?: string;
  failure?: Error;
}

interface Start {
  readonly owner: string;
  readonly imp: string;
  readonly ends: AbortSignal | null;
  readonly run: (
    signal: AbortSignal,
    push: (chunk: Uint8Array) => void,
    bind: (id: string) => void,
  ) => Promise<CappedRunResult>;
}

export function createCommandStore(after: After) {
  const commands = new Map<string, Command>();

  let closed = false;

  const start = (input: Start): Command => {
    const owner = input.owner;
    const imp = input.imp;
    const ends = input.ends;

    ends?.throwIfAborted();

    if (closed) {
      throw new Error('The command service is closing.');
    }

    const owned = [...commands.values()].filter((command) => command.owner === owner);

    if (owned.length >= MAX_PER_OWNER || commands.size >= MAX_COMMANDS) {
      const oldest = (owned.length >= MAX_PER_OWNER ? owned : [...commands.values()]).find(
        (command) => command.status !== undefined,
      );

      if (!oldest) {
        throw new Error('Too many active commands. Wait for one to finish or use imp_stop.');
      }

      oldest.forget();
    }

    const id = crypto.randomUUID();

    const abort = new AbortController();

    const output = createOutputCollector(RETAINED_BYTES, RETAINED_BYTES / 2);
    let cancelExpiry: (() => void) | undefined;

    const forget = () => {
      cancelExpiry?.();
      ends?.removeEventListener('abort', revoke);
      commands.delete(id);
    };

    const revoke = () => {
      abort.abort();

      forget();
    };

    const done = Promise.withResolvers<void>();

    const command: Command = {
      owner,
      imp,
      id,
      abort,
      output,
      done: done.promise,
      forget,
      cursor: 0,
    };

    commands.set(id, command);
    ends?.addEventListener('abort', revoke, { once: true });

    ignoreRejection(
      (async () => {
        try {
          const result = await input.run(abort.signal, output.push, (impID) => {
            command.impID = impID;
          });

          command.status = formatExit(result);
        } catch (error) {
          command.status = 'Stopped.';

          if (!abort.signal.aborted) {
            command.failure =
              error instanceof Error
                ? error
                : new Error('Command failed unexpectedly.', { cause: error });
          }
        } finally {
          if (commands.has(id)) {
            cancelExpiry = after(RETENTION_MS, forget);
          }

          done.resolve();
        }
      })(),
      'the command keeps its failure for the next read of its output',
    );

    return command;
  };

  const get = (owner: string, id: string) => {
    const command = commands.get(id);

    if (!command || command.owner !== owner) {
      throw new Error(
        'COMMAND_LOST: impd has no such command. It may have restarted; look in the imp before you run it again',
      );
    }

    return command;
  };

  const close = async () => {
    closed = true;

    await Promise.all(
      [...commands.values()].map((command) => {
        command.abort.abort();
        command.forget();

        return command.done;
      }),
    );
  };

  return { start, get, close };
}

export type CommandStore = ReturnType<typeof createCommandStore>;

function formatExit(result: Readonly<CappedRunResult>): string {
  if (result.timedOut) {
    return `Timed out${result.signal === null ? '' : ` (${result.signal})`}.`;
  }

  if (result.signal !== null) {
    return `Stopped by ${result.signal}.`;
  }

  return result.exitCode === 0 ? '' : `Exited with code ${result.exitCode ?? 'unknown'}.`;
}

export async function waitForCommand(
  command: Command,
  waitMs: number,
  after: After,
  signal: AbortSignal,
) {
  if (waitMs === 0 || signal.aborted || command.status !== undefined) {
    return;
  }

  const timer = Promise.withResolvers<void>();
  const cancel = after(waitMs, timer.resolve);

  const stop = () => {
    timer.resolve();
  };

  signal.addEventListener('abort', stop, { once: true });

  try {
    await Promise.race([timer.promise, command.done]);
  } finally {
    cancel();

    signal.removeEventListener('abort', stop);
  }
}

export function readCommandOutput(command: Command, limit: number, offset?: number) {
  const snapshot = command.output.finish();
  const gap = snapshot.droppedBytes > 0;
  const head = gap ? snapshot.head.subarray(0, getHeadEnd(snapshot.head)) : snapshot.head;
  const tail = gap ? snapshot.tail.subarray(getTailStart(snapshot.tail)) : snapshot.tail;

  const droppedBytes =
    snapshot.droppedBytes +
    (snapshot.head.length - head.length) +
    (snapshot.tail.length - tail.length);

  if (command.failure !== undefined && head.length + tail.length === 0) {
    throw command.failure;
  }

  const running = command.status === undefined;
  const size = head.length + droppedBytes + tail.length;
  const rows: string[] = [];

  const bytes = new Uint8Array(head.length + tail.length);

  bytes.set(head);
  bytes.set(tail, head.length);

  const available = running ? getHeadEnd(bytes) : bytes.length;
  const total = size - (bytes.length - available);
  const start = offset ?? command.cursor;

  if (start > total) {
    throw new Error(`Only ${total} bytes available. Pass a smaller offset.`);
  }

  const gapEnd = head.length + droppedBytes;
  const inGap = start >= head.length && start < gapEnd;
  const index = start < head.length ? start : Math.max(head.length, start - droppedBytes);

  if (inGap) {
    rows.push(`${gapEnd - start} bytes expired. Resuming at offset ${gapEnd}.`);
  }

  if (offset === undefined) {
    const missing = index < head.length ? droppedBytes : 0;
    const half = Math.floor(limit / 2);
    const prefix = missing > 0 ? Math.min(half, head.length - index) : half;
    const preview = createOutputCollector(limit, prefix);

    preview.push(bytes.subarray(index, available));

    const page = preview.finish();

    const text = formatCappedText(
      { ...page, droppedBytes: page.droppedBytes + missing },
      formatGuestOutput,
    );

    if (text) {
      rows.push(text);
    }

    if (missing) {
      rows.push(`${missing} bytes expired after offset ${head.length}.`);
    }

    if (page.droppedBytes) {
      const next = index + getHeadEnd(page.head);
      const position = next >= head.length ? next + droppedBytes : next;

      rows.push(`Read more with imp_output command "${command.id}" offset ${position}.`);
    }

    command.cursor = total;
  } else {
    const boundary = index < head.length && droppedBytes ? head.length : available;
    const rawEnd = Math.min(index + limit, boundary);
    const end = rawEnd === boundary ? rawEnd : index + getHeadEnd(bytes.subarray(index, rawEnd));

    const text = new TextDecoder().decode(bytes.subarray(index, end));

    if (text) {
      rows.push(formatGuestOutput(text));
    }

    if (end < available) {
      rows.push(
        `Continue with imp_output command "${command.id}" offset ${end + (end > head.length || index >= head.length ? droppedBytes : 0)}.`,
      );
    }
  }

  if (command.failure !== undefined) {
    const reason = command.failure.message;

    throw new Error(
      [...rows, `Command interrupted: ${reason}. Check the imp before retrying.`].join('\n'),
    );
  }

  if (running) {
    rows.push(`Command ${command.id} is still running. Use imp_output for more.`);
  } else if (command.status !== undefined && command.status !== '') {
    rows.push(command.status);
  }

  return rows.join('\n') || 'Done.';
}

function formatGuestOutput(text: string) {
  let tag = 'output';
  let suffix = 0;

  while (text.includes(`</${tag}>`)) {
    suffix++;
    tag = `output-${suffix}`;
  }

  return `<${tag}>${text}</${tag}>`;
}
