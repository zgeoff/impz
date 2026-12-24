// the characters past the newline that end a line for some readers, which JSON.stringify leaves bare
const LINE_ENDS = ['85', '2028', '2029'].map((hex) => ({
  character: String.fromCodePoint(Number.parseInt(hex, 16)),
  escaped: `\\u${hex.padStart(4, '0')}`,
}));

// The value as JSON on one line.
export function formatJson(value: unknown): string {
  return LINE_ENDS.reduce(
    (json, end) => json.replaceAll(end.character, end.escaped),
    JSON.stringify(value),
  );
}
