import { toImageFailure } from './to-image-failure';

// A call of the images service that throws its refusals as impd's own error
export function makeImageCall<Input extends readonly unknown[], Result>(
  call: (...input: Input) => Promise<Result>,
): (...input: Input) => Promise<Result> {
  return async (...input) => {
    try {
      return await call(...input);
    } catch (error) {
      throw toImageFailure(error);
    }
  };
}
