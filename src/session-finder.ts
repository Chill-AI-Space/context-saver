/**
 * Session finder — thin re-export from claude-paths.ts for backward compatibility.
 */
import { findProjectDirName, findCurrentSession as findSession } from './claude-paths.ts';
import type { SessionInfo } from './claude-paths.ts';

/** Convert CWD to Claude's project directory name */
export function cwdToProjectDir(cwd: string): string {
  return findProjectDirName(cwd) || cwd.replace(/\//g, '-');
}

export type { SessionInfo };

/** Find the most recently modified JSONL in the project's Claude directory */
export function findCurrentSession(cwd: string): SessionInfo | null {
  return findSession(cwd);
}
