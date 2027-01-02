import type { Builders } from '../../services/images/types';

// The builders of a test that builds nothing and pulls through no guest.
export function buildIdleBuilders(): Builders {
  return {
    withBuilder: (options) =>
      Promise.reject(new Error(`this test has no builder for ${options.imageName}`)),
  };
}
