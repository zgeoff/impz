const BEGIN = /^\s*begin\b/iu;
const END = /^\s*(?:commit|rollback)\b/iu;

// The statements of the first transaction that writes `table`, from its `begin` to its `commit` or
// `rollback`; empty when no transaction writes it.
export function collectWriteTransaction(statements: readonly string[], table: string): string[] {
  const write = new RegExp(
    String.raw`^\s*(?:insert(?:\s+or\s+ignore)?\s+into|update|delete\s+from)\s+"${table}"`,
    'iu',
  );

  const open = { at: -1 };

  for (const [index, statement] of statements.entries()) {
    if (BEGIN.test(statement)) {
      open.at = index;
    } else if (END.test(statement)) {
      open.at = -1;
    } else if (open.at !== -1 && write.test(statement)) {
      const ended = statements.findIndex((each, at) => at > index && END.test(each));
      const end = ended === -1 ? statements.length : ended + 1;

      return statements.slice(open.at, end);
    }
  }

  return [];
}
