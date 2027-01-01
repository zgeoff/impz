import invariant from 'tiny-invariant';

type WrapCall = <T>(method: string, run: () => Promise<T>) => Promise<T>;

// Replaces each named method of the target with one that hands its call to `wrapCall`, which can
// record it, hold it, or cut it before or after it runs. The target stays the same object, since a
// fake can know the parts it made by their identity.
export function wrapAsyncCalls<T extends object>(
  target: T,
  methods: readonly (string & keyof T)[],
  wrapCall: WrapCall,
): T {
  for (const name of methods) {
    const method: unknown = Reflect.get(target, name);

    invariant(typeof method === 'function', `${name} is not a method`);

    Reflect.set(target, name, (...args: unknown[]) =>
      wrapCall(name, () => Promise.resolve(Reflect.apply(method, target, args))),
    );
  }

  return target;
}
