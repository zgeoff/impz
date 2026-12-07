// The text a caller names an imp by: `project/name`, or the plain name of an imp with no project.
export function formatImpRef(
  imp: Readonly<{ project?: string | null | undefined; name: string }>,
): string {
  return imp.project === null || imp.project === undefined
    ? imp.name
    : `${imp.project}/${imp.name}`;
}
