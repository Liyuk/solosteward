// The legacy daemon state dir under a workspace root. A caller that knows the resolver's stateDir passes it instead.
import { join } from 'node:path';
import { IN_REPO_DIR } from './project-paths.ts';

export const legacyStateDir = (root: string): string => join(root, IN_REPO_DIR, 'state');
