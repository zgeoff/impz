const MAX_BYTES = 4 * 1024 * 1024;

export function buildEdit(content: string, old: string, replacement: string, replaceAll: boolean) {
  let count = 0;
  const lines: number[] = [];
  let line = 1;
  let previous = 0;
  const step = replaceAll ? old.length : 1;

  for (let index = content.indexOf(old); index >= 0; index = content.indexOf(old, index + step)) {
    count++;

    if (lines.length < 5) {
      for (let position = previous; position < index; position++) {
        if (content[position] === '\n') {
          line++;
        }
      }

      previous = index;

      lines.push(line);
    }
  }

  if (count === 0) {
    throw new Error('No exact match. Use imp_read and copy the text without line numbers.');
  }

  if (count > 1 && !replaceAll) {
    throw new Error(
      `Found ${count} matches on lines ${lines.join(', ')}${count > 5 ? '…' : ''}. Include more context in old or set replaceAll to true.`,
    );
  }

  const encoder = new TextEncoder();

  const size =
    encoder.encode(content).length +
    count * (encoder.encode(replacement).length - encoder.encode(old).length);

  if (size > MAX_BYTES) {
    throw new Error('The edited file would exceed 4 MiB. Use imp_exec to edit it in the guest.');
  }

  return {
    bytes: encoder.encode(content.replaceAll(old, () => replacement)),
    summary: count === 1 ? `line ${line}` : `${count} matches`,
  };
}
