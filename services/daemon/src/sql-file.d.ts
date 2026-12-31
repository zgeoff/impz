// `bun build --compile` embeds a query imported with `{ type: 'text' }` in the binary
declare module '*.sql' {
  const text: string;

  export default text;
}
