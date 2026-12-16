import { isImpAllowed } from '../rules/is-imp-allowed';
import type { AccessGrant } from './access-grant-schema';
import type { ImpAttributes } from './imp-attributes-schema';

// Whether the grant's `on` reaches the imp, whatever the grant's scope. A `self` grant reaches an
// imp only for a caller that knows its own imp, so this answers false for it.
export function isGrantMatching(
  grant: Readonly<AccessGrant>,
  imp: Readonly<ImpAttributes>,
): boolean {
  if (grant.on === 'all') {
    return true;
  }

  if (grant.on === 'self') {
    return false;
  }

  const selector = grant.on;
  const projects = selector.projects;
  const owners = selector.owners;
  const labels = selector.labels;
  const names = selector.names;
  const project = imp.project ?? '-';

  // names with no projects reach only imps with no project
  if (
    projects === undefined
      ? names !== undefined && imp.project !== null
      : !projects.includes(project)
  ) {
    return false;
  }

  if (owners !== undefined) {
    const owner = imp.owner;

    if (
      owner === null ||
      !owners.some((each) => each.iss === owner.iss && each.sub === owner.sub)
    ) {
      return false;
    }
  }

  if (
    labels !== undefined &&
    !Object.entries(labels).every(([key, value]) => imp.labels[key] === value)
  ) {
    return false;
  }

  return names === undefined || isImpAllowed(names, imp.name);
}
