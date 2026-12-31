export interface DashboardDeps {
  // null: no pages were built into this impd
  readonly folder: string | null;

  // null when the path isn't a file
  readonly readFile: (path: string) => Promise<Blob | null>;
}
