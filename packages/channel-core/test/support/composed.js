import { apply as core } from '../../src/index.js';
import { apply as runtime } from '../../../assistant-runtime/src/index.js';
import { apply as tasks } from '../../../assistant-tasks/src/index.js';
import { apply as roles } from '../../../assistant-roles/src/index.js';

// The full profile is assembled here; core itself never imports role implementations.
export function apply(ctx, config = {}) {
  runtime(ctx, config);
  roles(ctx, config);
  core(ctx, config);
  tasks(ctx);
}
