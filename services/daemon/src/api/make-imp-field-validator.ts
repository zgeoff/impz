import type { PublicPart } from '@impz/api/public';
import invariant from 'tiny-invariant';
import * as z from 'zod';

export function makeImpFieldValidator(name: string, fields: NonNullable<PublicPart['impFields']>) {
  const schema = z.strictObject(fields);

  return (id: string, value: object) => {
    invariant(
      Object.keys(value).every((key) => Object.hasOwn(fields, key)),
      `Unexpected field from ${name} for ${id}`,
    );

    return schema.parseAsync(value);
  };
}
