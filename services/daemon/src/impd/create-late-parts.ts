import invariant from 'tiny-invariant';

interface LateParts<T> {
  readonly attach: (parts: T) => void;
  readonly read: () => T;
}

// The operation runner needs an operation before the parts of its steps exist, so the steps read
// their parts when they run.
export function createLateParts<T>(missing: string): LateParts<T> {
  const held: { parts: T | null } = { parts: null };

  return {
    attach: (parts) => {
      held.parts = parts;
    },
    read: () => {
      invariant(held.parts !== null, missing);

      return held.parts;
    },
  };
}
