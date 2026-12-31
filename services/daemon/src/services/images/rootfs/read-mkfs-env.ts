// libarchive reads a tar's names through the process locale, and a name that is not ASCII fails
// to convert in the C locale that imp-host runs in.
export function readMkfsEnv(): Record<string, string> {
  const own = Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value] as const],
    ),
  );

  return { ...own, LC_ALL: 'C.UTF-8' };
}
