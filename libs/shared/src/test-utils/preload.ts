import { bypassAmbientProxy } from './bypass-ambient-proxy';
import { registerTracing } from './register-tracing';
import { removeAmbientImpEnv } from './remove-ambient-imp-env';
import { setFakerSeed } from './set-faker-seed';

removeAmbientImpEnv();
bypassAmbientProxy();
setFakerSeed();
registerTracing();
