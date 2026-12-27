// The composition root reads it from the data folder, or makes it, before it opens the database. It
// has no table, loop or hook, so it is a value and no part of the feature list.
export interface HostIdentity {
  // 32 hex digits
  readonly hostID: string;

  // host:<hostID>
  readonly issuer: string;
}
