import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const CLAUDE_PROJECTS_DIR = join(HOME, '.claude', 'projects');

/** Convert CWD to Claude's project directory name (same as pathToProjectDir) */
export function cwdToProjectDir(cwd: string): string {
  return cwd.replace(/\//g, '-');
}

export interface SessionInfo {
  sessionId: string;
  jsonlPath: string;
  projectDir: string;
}

/** Find the most recently modified JSONL in the project's Claude directory */
export function findCurrentSession(cwd: string): SessionInfo | null {
  const projectDirName = cwdToProjectDir(cwd);
  const projectDir = join(CLAUDE_PROJECTS_DIR, projectDirName);

  let files: string[];
  try {
    files = readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
  } catch {
    return null;
  }

  if (files.length === 0) return null;

  // Find most recently modified JSONL
  let newest: { file: string; mtime: number } | null = null;
  for (const file of files) {
    const fullPath = join(projectDir, file);
    try {
      const stat = statSync(fullPath);
      if (!newest || stat.mtimeMs > newest.mtime) {
        newest = { file, mtime: stat.mtimeMs };
      }
    } catch {
      continue;
    }
  }

  if (!newest) return null;

  const sessionId = newest.file.replace('.jsonl', '');
  return {
    sessionId,
    jsonlPath: join(projectDir, newest.file),
    projectDir,
  };
}
