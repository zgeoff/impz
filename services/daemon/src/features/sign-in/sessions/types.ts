export interface DashboardSession {
  // a hash of the cookie's value
  readonly id: string;
  readonly expiresAtMs: number;
}
