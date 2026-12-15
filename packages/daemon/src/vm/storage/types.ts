// A key that a migrated artifact carries names files where today's layout keeps them: an image's
// digest, `<impId>/<checkpointId>`, `<impId>/sleep`, or `templates/<key>`. A staging key is
// `<impId>/new-<operationId>` or `templates/new-<buildId>`. A new key is its ID.
export type ParsedStorageKey =
  | { readonly kind: 'artifact'; readonly key: string }
  | { readonly kind: 'legacy-image'; readonly digest: string }
  | {
      readonly kind: 'legacy-checkpoint';
      readonly impId: string;
      readonly checkpointId: string;
    }

  // the files of an imp's sleep memory, where its snapshot folder keeps them
  | { readonly kind: 'legacy-sleep'; readonly impId: string }

  // The folder in an imp's snapshot folder that a sleep's snapshot is written into, where the imp's
  // jail can reach it, until the sleep commits it as an artifact.
  | { readonly kind: 'sleep-stage'; readonly impId: string; readonly operationId: string }

  // the folder of a boot template that an older impd built, in the templates folder
  | { readonly kind: 'legacy-template'; readonly key: string }

  // The folder in the templates folder that a template build's snapshot is written into, where the
  // build's jail can reach it, until the build commits it as an artifact.
  | { readonly kind: 'template-stage'; readonly buildId: string };

// one record of a disk delta, at its offset in the disk
export interface DeltaRecord {
  readonly offset: number;
  readonly length: number;
  readonly kind: 'data' | 'zero';
}
