import type { CopyPath } from '@impz/daemon/host/core/field-rules';
import type { Definition } from '@impz/daemon/host/core/imp';
import type { FilesID, Json } from '@impz/daemon/host/core/types';

declare const impCopy: unique symbol;

// An imp's definition and its features' parts, on their way to another imp. Only exportImp and
// parseCopy make one. Its JSON is a stored format: a newer impd reads every older version.
export interface ImpCopy<P extends CopyPath> {
  readonly [impCopy]: true;
  readonly path: P;

  // to read, such as the name that a restore must find free
  readonly definition: Definition;

  // The saved files that its parts name, oldest first. Whoever sends the copy holds them in the
  // transaction of the export, and sends them with it.
  readonly files: readonly FilesID[];

  // also holds what the parts left behind on this path, for CreatedImp.left at the other end
  readonly toJson: () => Json;
}
