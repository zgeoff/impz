// the parts whose tables are open even in an impd that runs no guest
export const TABLES_ONLY_OWNERS: ReadonlySet<string> = new Set([
  'access',
  'credential-broker',
  'images',
  'network-policy',
  'programs',
  'public-exposure',
  'secrets-and-grants',
]);
