import type { publicParts } from '@impz/api';
import type { PublicPart } from '@impz/api/public';
import type { ApiPart, Handlers } from './types';

export type RegisteredPart<
  Declarations extends Readonly<Record<string, PublicPart>> = typeof publicParts,
> = {
  [Name in keyof Declarations]: ApiPart & { readonly name: Name } & (Declarations[Name] extends {
      readonly procedures: object;
    }
      ? { readonly procedures: Handlers<Name, Declarations> }
      : { readonly procedures?: never });
}[keyof Declarations];
