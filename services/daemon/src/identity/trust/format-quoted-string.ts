export function formatQuotedString(value: string): string {
  return `"${value.replaceAll(String.raw`\\`, String.raw`\\\\`).replaceAll('"', String.raw`\\"`)}"`;
}
