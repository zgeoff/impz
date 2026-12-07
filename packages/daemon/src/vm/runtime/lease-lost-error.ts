// A step that needs its slot's lease found it gone, retiring, held by another imp or slot, or
// unreadable. It says nothing about the sleep memory, so a wake that ends with it keeps the memory
// and boots nothing fresh.
export class LeaseLostError extends Error {
  override name = 'LeaseLostError';
}
