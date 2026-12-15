interface FilePage {
  readonly startLine: number;
  readonly lines: number;
  readonly offset: number;
  readonly maxBytes: number;
  readonly encoding: 'utf8' | 'base64';
}

export function formatFilePage(bytes: Uint8Array, input: Readonly<FilePage>): string {
  const startLine = input.startLine;
  const lines = input.lines;
  const offset = input.offset;
  const maxBytes = input.maxBytes;
  const more = bytes.length > maxBytes;
  const page = bytes.subarray(0, maxBytes);

  if (input.encoding === 'base64') {
    return (
      page.toBase64() +
      (more ? `\nContinue with startLine ${startLine} and offset ${offset + page.length}.` : '')
    );
  }

  const rows: string[] = [];
  let start = 0;
  let line = startLine;

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  for (let index = 0; index < page.length; index++) {
    if (page[index] !== 10) {
      continue;
    }

    rows.push(`${line}  ${decoder.decode(page.subarray(start, index))}`);

    line++;
    start = index + 1;

    if (rows.length === lines) {
      break;
    }
  }

  if (rows.length === lines && (start < page.length || more)) {
    rows.push(`Continue with startLine ${line}.`);
  } else {
    const last = decoder.decode(page.subarray(start), { stream: more });

    if (last.length > 0) {
      rows.push(`${line}  ${last}`);
    }

    if (more) {
      const next = (line === startLine ? offset : 0) + new TextEncoder().encode(last).length;

      rows.push(`Continue with startLine ${line} and offset ${next}.`);
    } else {
      rows.push('End of file.');
    }
  }

  return rows.join('\n');
}
