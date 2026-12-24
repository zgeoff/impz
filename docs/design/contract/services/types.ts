// Words that two services share. No service imports another.
import type { Refused } from '../core/refused';
import type { FilesID, Trx } from '../core/types';

// A new binding of a secret gets a new generation. A name alone never identifies one.
export interface SecretRef {
  readonly name: string;
  readonly generation: string;
}

export interface Image {
  // what a create takes
  readonly files: FilesID;

  // image: from a registry or a build. template: from an imp.
  readonly kind: 'image' | 'template';

  // the first is the one it was made under
  readonly names: readonly string[];
  readonly aliases: readonly string[];
  readonly ref: string;

  // of the registry's manifest, or impd's own; not the digest of the files
  readonly digest: string;
  readonly arch: string;

  // for a template
  readonly sourceImp: string | null;
  readonly lastUsedAtMs: number;
}

// decides on the image as it is now, inside the write
export type ImageCheck = (trx: Trx, image: Image | null) => Promise<Refused | null>;
