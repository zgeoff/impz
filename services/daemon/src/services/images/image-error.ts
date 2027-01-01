import type { Json } from '../../core/tables/types';

interface ImageErrorOptions {
  readonly message: string;
  readonly data?: Json;
}

// A refusal of this service on its way out of deep work, such as a stream that it has to stop
export class ImageError extends Error {
  override name = 'ImageError';

  readonly code: string;

  readonly data: Json | undefined;

  constructor(code: string, options: ImageErrorOptions) {
    super(options.message);

    this.code = code;
    this.data = options.data;
  }
}
