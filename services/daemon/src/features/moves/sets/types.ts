export interface OciIndex {
  readonly schemaVersion: 2;
  readonly mediaType: 'application/vnd.oci.image.index.v1+json';
  readonly manifests: readonly {
    readonly mediaType: string;
    readonly digest: string;
    readonly size: number;
    readonly artifactType: string;

    // `dev.impz.artifact.id`, `dev.impz.artifact.kind`, and `dev.impz.artifact.tags`, a JSON
    // list of `{ scope, name }`
    readonly annotations: Readonly<Record<string, string>>;
  }[];
  readonly annotations: Readonly<Record<string, string>>;
}
