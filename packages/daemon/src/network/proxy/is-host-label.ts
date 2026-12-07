// A DNS label of 63 characters or fewer. Which imp holds it is a question for the database. A
// trailing hyphen passes, because `NameSchema` allows it and an imp named so is served today; the
// tailnet names refuse such a label a service, where the tailnet's own rule bars it.
export function isHostLabel(label: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/u.test(label);
}
