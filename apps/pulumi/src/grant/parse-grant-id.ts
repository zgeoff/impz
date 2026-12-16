// A grant's ID joins the imp's name and the secret's with a `/`, which no name in impd holds.
export function parseGrantID(id: string): { readonly imp: string; readonly secret: string } | null {
  const [imp, secret, ...rest] = id.split('/');

  if (imp === undefined || secret === undefined || rest.length > 0 || imp === '' || secret === '') {
    return null;
  }

  return { imp, secret };
}
