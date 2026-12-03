// The URN that the engine gives a resource of this impz type, such as Token.
export function buildUrn(
  type:
    | 'Token'
    | 'Secret'
    | 'Grant'
    | 'Network'
    | 'NetworkMember'
    | 'Image'
    | 'ImageAlias'
    | 'Template',
  name: string,
): string {
  return `urn:pulumi:dev::project::impz:index:${type}::${name}`;
}
