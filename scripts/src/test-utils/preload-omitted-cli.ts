import invariant from 'tiny-invariant';
import { loadOmittedBuild } from './load-omitted-build';

const feature = process.env['OMITTED_FEATURE'];

invariant(feature === 'events-and-operations' || feature === 'leases');
loadOmittedBuild(process.cwd(), feature);
