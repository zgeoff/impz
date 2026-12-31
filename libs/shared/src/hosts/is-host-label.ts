// A DNS label of 63 characters or fewer. A trailing hyphen passes, though DNS bars one, because
// names that end so are served today.
export function isHostLabel(label: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/u.test(label);
}
