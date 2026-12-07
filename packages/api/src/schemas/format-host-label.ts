// The one DNS label an imp is served at: its bare name with no project, and `<name>--<project>` in
// one. A name with no project may hold `--`, so two imps can share a label; impd refuses to write
// the second, and reads an imp by this label's equality, never by splitting a label.
export function formatHostLabel(imp: Readonly<{ project: string | null; name: string }>): string {
  return imp.project === null ? imp.name : `${imp.name}--${imp.project}`;
}
