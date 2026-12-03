const MIN_UPLOAD_BYTES = 2 * 1024 ** 3;

interface UploadInput {
  readonly part: string;
  readonly path: string | undefined;
  readonly sizeBytes: number;
}

// The reasons that the inputs cannot give a qualifying measurement: each part is a real file of at
// least 2 GiB.
export function collectInputProblems(inputs: readonly UploadInput[]): string[] {
  return inputs.flatMap((input) => {
    if (input.path === undefined) {
      return [`give --${input.part} a real ${input.part} file`];
    }

    return input.sizeBytes < MIN_UPLOAD_BYTES
      ? [`${input.path} is ${String(input.sizeBytes)} bytes, under 2 GiB`]
      : [];
  });
}
