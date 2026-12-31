import type { ApiPart } from '../../api/types';
import { DASHBOARD_PATH, createDashboardFiles } from './create-dashboard-files';
import type { DashboardDeps } from './types';

export function createDashboard(deps: Readonly<DashboardDeps>) {
  const files = createDashboardFiles(deps);
  const route = { on: ['api'], answersWithin: { seconds: 25 } } as const;

  return {
    name: 'dashboard',
    routes: [
      { ...route, path: '/', handle: forReads(redirectToDashboard) },
      { ...route, path: `${DASHBOARD_PATH}*`, handle: forReads(files.serve) },
    ],
  } as const satisfies ApiPart;
}

type Serve = (request: Request) => Promise<Response>;

function forReads(serve: Serve): Serve {
  return (request) =>
    request.method === 'GET' || request.method === 'HEAD'
      ? serve(request)
      : Promise.resolve(new Response('not found\n', { status: 404 }));
}

function redirectToDashboard(): Promise<Response> {
  return Promise.resolve(Response.redirect(DASHBOARD_PATH, 302));
}
