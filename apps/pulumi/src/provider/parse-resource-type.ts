// The resource type in a URN, such as impz:index:Token in
// urn:pulumi:dev::project::impz:index:Token::name. A parent's type joins the child's with `$`.
export function parseResourceType(urn: string): string {
  const typeChain = urn.split('::')[2] ?? '';

  return typeChain.split('$').at(-1) ?? '';
}
