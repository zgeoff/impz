// A DNS label of 63 characters or fewer. Which imp holds it is a question for the database.
export function isHostLabel(label: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/u.test(label);
}
