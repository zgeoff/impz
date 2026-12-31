import * as z from 'zod';
import { formatCappedText } from '../exec/create-output-collector';
import { runCapped } from '../exec/run-capped';
import type { CappedRunResult } from '../exec/run-capped';
import { buildEdit } from './build-edit';
import { defineTool } from './define-tool';
import type { Tool, ToolContext } from './define-tool';
import { formatFilePage } from './format-file-page';
import { ImpNameInput } from './imp-tools';
import { READ_SCRIPT } from './read-script';
import { WRITE_SCRIPT } from './write-script';

const DEFAULT_READ_BYTES = 8 * 1024;
const MAX_READ_BYTES = 64 * 1024;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const FILE_TIMEOUT_MS = 60_000;
const STDERR_BYTES = 4096;

// An absolute path cannot reach a command as a flag.
const GuestPathInput = z
  .string()
  .startsWith('/', 'must be an absolute path')
  .describe('An absolute path in the imp, such as /app/main.ts.');

const EncodingInput = z
  .enum(['utf8', 'base64'])
  .default('utf8')
  .describe('utf8 for text, base64 for any bytes (default utf8)');

export const FILE_TOOLS: readonly Tool[] = [
  defineTool({
    name: 'imp_read',
    scope: 'exec',
    description:
      'Reads numbered lines from a file. Use it to inspect text or prepare an imp_edit. To search files use imp_exec. You get up to 100 lines or 8 KiB by default, with instructions to continue.',
    input: z.strictObject({
      imp: ImpNameInput,
      path: GuestPathInput,
      encoding: EncodingInput,
      startLine: z
        .int()
        .min(1)
        .max(2_147_483_647)
        .default(1)
        .describe('First line to read, such as 40. Omit to start at line 1.'),
      lines: z
        .int()
        .min(1)
        .max(500)
        .default(100)
        .describe(
          'Number of text lines, such as 20. Omit for 100. Base64 uses only the byte limit.',
        ),
      offset: z
        .int()
        .min(0)
        .max(Number.MAX_SAFE_INTEGER - 65_536)
        .default(0)
        .describe(
          'Bytes to skip on the first line, such as 8192 from a previous read. Omit for zero.',
        ),
      maxBytes: z
        .int()
        .min(4)
        .max(MAX_READ_BYTES)
        .default(DEFAULT_READ_BYTES)
        .describe('Maximum source bytes to return, such as 4096. Omit for 8192.'),
    }),
    annotations: { title: 'Read a file', readOnlyHint: true, openWorldHint: false },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const count = String(input.maxBytes + 1);

      const argv =
        input.startLine === 1 && input.offset === 0
          ? ['head', '-c', count, input.path]
          : [
              '/bin/sh',
              '-c',
              READ_SCRIPT,
              'sh',
              input.path,
              String(input.startLine),
              String(input.offset),
              count,
              input.encoding,
            ];

      const result = await runFileCommand(context, input.imp, {
        argv,
        maxOutputBytes: input.maxBytes + 1,
      });

      const failed = formatFailure(result, `could not read ${input.path}`);

      if (failed !== null) {
        throw new Error(failed);
      }

      if (result.stderr.head.length > 0) {
        throw new Error(formatCappedText(result.stderr));
      }

      try {
        return { text: formatFilePage(result.stdout.head, input) };
      } catch {
        throw new Error(`${input.path} is not valid UTF-8; read it with encoding base64`);
      }
    },
  }),
  defineTool({
    name: 'imp_edit',
    scope: 'exec',
    description:
      'Replaces exact text in a UTF-8 file and reports the line or match count. Use it for a focused change. To create or replace a whole file use imp_write. Files and edits must fit in 4 MiB. The guest needs sha256sum.',
    input: z.strictObject({
      imp: ImpNameInput,
      path: GuestPathInput,
      old: z
        .string()
        .min(1)
        .describe('Exact text without line numbers, such as return subtotal. Include whitespace.'),
      new: z
        .string()
        .describe('Literal replacement, such as return total. Use an empty string to delete.'),
      replaceAll: z
        .boolean()
        .default(false)
        .describe(
          'Set true to replace every non-overlapping match. Omit to require a unique match.',
        ),
    }),
    annotations: {
      title: 'Edit a file',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const read = await runFileCommand(context, input.imp, {
        argv: ['head', '-c', String(MAX_WRITE_BYTES + 1), input.path],
        maxOutputBytes: MAX_WRITE_BYTES + 1,
      });

      const failed = formatFailure(read, `could not read ${input.path}`);

      if (failed !== null) {
        throw new Error(failed);
      }

      const bytes = read.stdout.head;

      if (bytes.length > MAX_WRITE_BYTES) {
        throw new Error('File exceeds 4 MiB. Use imp_exec to edit it in the guest.');
      }

      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

      const edit = buildEdit(content, input.old, input.new, input.replaceAll);

      const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

      await writeFile(context, input, edit.bytes, digest);

      return { text: `Updated ${input.path} (${edit.summary}).` };
    },
  }),
  defineTool({
    name: 'imp_write',
    scope: 'exec',
    description:
      'Writes a whole file and reports its path and byte count. Use it to create a file and any missing parent directories. For a small change use imp_edit. You can write up to 4 MiB. Writes follow symlinks and replace files atomically while keeping the mode.',
    input: z.strictObject({
      imp: ImpNameInput,
      path: GuestPathInput,
      content: z.string().describe('The whole file as text, such as hello, or base64 if selected.'),
      encoding: EncodingInput,
    }),
    annotations: {
      title: 'Write a file',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const bytes = decodeContent(input.content, input.encoding);

      if (bytes.byteLength > MAX_WRITE_BYTES) {
        throw new Error(
          `the content is ${String(bytes.byteLength)} bytes; the most is ${String(MAX_WRITE_BYTES)}`,
        );
      }

      await writeFile(context, input, bytes);

      return { text: `Wrote ${bytes.byteLength} bytes to ${input.path}.` };
    },
  }),
];

interface FileCommand {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array;
  readonly maxOutputBytes: number;
}

function runFileCommand(
  context: Readonly<ToolContext>,
  name: string,
  command: Readonly<FileCommand>,
): Promise<CappedRunResult> {
  return runCapped(context.client.openExec, name, {
    ...command,
    timeoutMs: FILE_TIMEOUT_MS,
    headBytes: command.maxOutputBytes,
    signal: context.waitSignal,
    killGraceMs: context.killGraceMs,
    after: context.after,
  });
}

function formatFailure(result: Readonly<CappedRunResult>, what: string): string | null {
  if (result.timedOut) {
    return `${what}: timed out after ${String(FILE_TIMEOUT_MS / 1000)} s`;
  }

  if (result.exitCode === 0) {
    return null;
  }

  const stderr = formatCappedText(result.stderr).trim();

  const exit =
    result.exitCode === null
      ? `signal ${result.signal ?? 'unknown'}`
      : `exit ${String(result.exitCode)}`;

  return `${what} (${exit})${stderr === '' ? '' : `: ${stderr}`}`;
}

async function writeFile(
  context: Readonly<ToolContext>,
  input: Readonly<{ imp: string; path: string }>,
  bytes: Uint8Array,
  digest?: string,
) {
  const result = await runFileCommand(context, input.imp, {
    argv: [
      '/bin/sh',
      '-c',
      WRITE_SCRIPT,
      'sh',
      input.path,
      ...(digest === undefined ? [] : [digest]),
    ],
    stdin: bytes,
    maxOutputBytes: STDERR_BYTES,
  });

  const failed = formatFailure(result, `could not write ${input.path}`);

  if (failed !== null) {
    throw new Error(failed);
  }
}

function decodeContent(content: string, encoding: 'utf8' | 'base64'): Uint8Array {
  if (encoding === 'utf8') {
    return new TextEncoder().encode(content);
  }

  try {
    return Uint8Array.fromBase64(content, { lastChunkHandling: 'strict' });
  } catch {
    throw new Error('content is not valid base64');
  }
}
