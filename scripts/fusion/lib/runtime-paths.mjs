// Canonical Fusion source and private runtime roots; no legacy migration fallback.
import {fileURLToPath} from 'node:url';
export const STATE_DIR = '/home/afrangry/.openclaw-fusion';
// Operate on the explicitly selected checkout, including an authorized task worktree.
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
