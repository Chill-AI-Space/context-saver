/**
 * Claude Code path discovery — works on any machine.
 * Single source of truth for finding Claude's directories, session JSONLs, etc.
 * Caches successful discoveries to avoid repeated scans.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';

// ── Core paths ──────────────────────────────────────────────

export const paths = {
  home: HOME,
  claudeDir: join(HOME, '.claude'),
  projectsDir: join(HOME, '.claude', 'projects'),
  settingsJson: join(HOME, '.claude', 'settings.json'),
  claudeJson: join(HOME, '.claude.json'),
  configDir: join(HOME, '.config', 'artifacts-mcp'),
  sessionsDir: join(HOME, '.config', 'artifacts-mcp', 'sessions'),
  snapshotsDir: join(HOME, '.config', 'artifacts-mcp', 'snapshots'),
  logsDir: join(HOME, '.config', 'artifacts-mcp', 'logs'),
  cacheFile: join(HOME, '.config', 'artifacts-mcp', 'path-cache.json'),
} as const;

// ── Path cache (cwd → project dir name) ─────────────────────

type PathCache = Record<string, string>;

let memoryCache: PathCache | null = null;

function loadCache(): PathCache {
  if (memoryCache) return memoryCache;
  try {
    memoryCache = JSON.parse(readFileSync(paths.cacheFile, 'utf-8'));
    return memoryCache!;
  } catch {
    memoryCache = {};
    return memoryCache;
  }
}

function saveCache(cache: PathCache): void {
  memoryCache = cache;
  try {
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(paths.cacheFile, JSON.stringify(cache));
  } catch {}
}

function cacheHit(cwd: string): string | null {
  const cache = loadCache();
  const dirName = cache[cwd];
  if (!dirName) return null;
  // Validate cache entry still exists
  const fullPath = join(paths.projectsDir, dirName);
  try {
    statSync(fullPath);
    return dirName;
  } catch {
    // Stale cache entry
    delete cache[cwd];
    saveCache(cache);
    return null;
  }
}

function cacheStore(cwd: string, dirName: string): void {
  const cache = loadCache();
  cache[cwd] = dirName;
  // Keep cache small — max 100 entries, evict oldest
  const keys = Object.keys(cache);
  if (keys.length > 100) {
    delete cache[keys[0]];
  }
  saveCache(cache);
}

// ── Discovery strategies ─────────────────────────────────────

/**
 * Convert CWD to Claude's project dir name.
 * Claude Code's conversion algorithm has changed across versions:
 * - Some versions: replace `/` with `-`
 * - Some versions: also replace `_` with `-`
 * We try multiple strategies and validate against actual dirs.
 */
function cwdCandidates(cwd: string): string[] {
  const candidates: string[] = [];
  // Strategy 1: exact `/` → `-`
  candidates.push(cwd.replace(/\//g, '-'));
  // Strategy 2: `/` and `_` → `-`
  const alt = cwd.replace(/[/_]/g, '-');
  if (!candidates.includes(alt)) candidates.push(alt);
  return candidates;
}

/**
 * Find the project directory name for a given CWD.
 * Uses cache first, then tries conversion strategies, then scans.
 */
export function findProjectDirName(cwd: string): string | null {
  // 1. Cache
  const cached = cacheHit(cwd);
  if (cached) return cached;

  // 2. Try known conversion strategies
  const candidates = cwdCandidates(cwd);
  for (const name of candidates) {
    const fullPath = join(paths.projectsDir, name);
    try {
      statSync(fullPath);
      cacheStore(cwd, name);
      return name;
    } catch {}
  }

  // 3. Fuzzy scan — find dirs that match when we normalize both sides
  try {
    const normalizedCwd = cwd.replace(/[/_\-]/g, '').toLowerCase();
    const dirs = readdirSync(paths.projectsDir);
    for (const dir of dirs) {
      const normalizedDir = dir.replace(/[/_\-]/g, '').toLowerCase();
      if (normalizedDir === normalizedCwd) {
        cacheStore(cwd, dir);
        return dir;
      }
    }
  } catch {}

  return null;
}

/**
 * Find a session JSONL by session ID — scans all project dirs.
 * This is the most reliable method when you have the session ID.
 */
export function findSessionJsonl(sessionId: string): string | null {
  const jsonlName = `${sessionId}.jsonl`;
  try {
    const dirs = readdirSync(paths.projectsDir);
    for (const dir of dirs) {
      const candidate = join(paths.projectsDir, dir, jsonlName);
      try {
        statSync(candidate);
        return candidate;
      } catch {}
    }
  } catch {}
  return null;
}

export interface SessionInfo {
  sessionId: string;
  jsonlPath: string;
  projectDir: string;
  size: number;
  mtimeMs: number;
}

/**
 * Find the most recently modified session in a given project dir.
 */
export function findRecentSession(projectDirName: string): SessionInfo | null {
  const projectDir = join(paths.projectsDir, projectDirName);
  let files: string[];
  try {
    files = readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
  } catch {
    return null;
  }
  if (files.length === 0) return null;

  let newest: SessionInfo | null = null;
  for (const file of files) {
    const fullPath = join(projectDir, file);
    try {
      const stat = statSync(fullPath);
      if (!newest || stat.mtimeMs > newest.mtimeMs) {
        newest = {
          sessionId: file.replace('.jsonl', ''),
          jsonlPath: fullPath,
          projectDir,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
    } catch {}
  }
  return newest;
}

/**
 * Find the current session for a CWD — combines project dir discovery + recent session.
 */
export function findCurrentSession(cwd: string): SessionInfo | null {
  const dirName = findProjectDirName(cwd);
  if (!dirName) return null;
  return findRecentSession(dirName);
}

/**
 * Get all Claude project directories with sessions.
 */
export function listProjects(): { dirName: string; sessionCount: number }[] {
  try {
    const dirs = readdirSync(paths.projectsDir);
    const results: { dirName: string; sessionCount: number }[] = [];
    for (const dir of dirs) {
      try {
        const files = readdirSync(join(paths.projectsDir, dir)).filter(f => f.endsWith('.jsonl'));
        if (files.length > 0) {
          results.push({ dirName: dir, sessionCount: files.length });
        }
      } catch {}
    }
    return results;
  } catch {
    return [];
  }
}

// ── Diagnostics ──────────────────────────────────────────────

export interface DiagnosticResult {
  name: string;
  ok: boolean;
  detail: string;
}

export function runDiagnostics(cwd?: string): DiagnosticResult[] {
  const results: DiagnosticResult[] = [];

  const check = (name: string, fn: () => string) => {
    try {
      const detail = fn();
      results.push({ name, ok: true, detail });
    } catch (err: any) {
      results.push({ name, ok: false, detail: err.message });
    }
  };

  // Core paths
  check('Claude dir exists', () => {
    if (!existsSync(paths.claudeDir)) throw new Error(`Not found: ${paths.claudeDir}`);
    return paths.claudeDir;
  });

  check('Projects dir exists', () => {
    if (!existsSync(paths.projectsDir)) throw new Error(`Not found: ${paths.projectsDir}`);
    const count = readdirSync(paths.projectsDir).length;
    return `${count} project dirs`;
  });

  check('Config dir writable', () => {
    mkdirSync(paths.configDir, { recursive: true });
    mkdirSync(paths.sessionsDir, { recursive: true });
    mkdirSync(paths.snapshotsDir, { recursive: true });
    mkdirSync(paths.logsDir, { recursive: true });
    return paths.configDir;
  });

  // Settings
  check('settings.json exists', () => {
    if (!existsSync(paths.settingsJson)) throw new Error(`Not found: ${paths.settingsJson}`);
    return paths.settingsJson;
  });

  check('Hooks registered', () => {
    const settings = JSON.parse(readFileSync(paths.settingsJson, 'utf-8'));
    const hooks = settings.hooks || {};
    const required = ['PostToolUse', 'PreCompact', 'UserPromptSubmit'];
    const missing = required.filter(h => {
      const groups = hooks[h] || [];
      return !groups.some((g: any) =>
        g.hooks?.some((hook: any) => hook.command?.includes('compact-by-parts') || hook.command?.includes('artifacts-mcp'))
      );
    });
    if (missing.length > 0) throw new Error(`Missing hooks: ${missing.join(', ')}`);
    return `${required.length} hooks OK`;
  });

  check('MCP server registered', () => {
    if (!existsSync(paths.claudeJson)) throw new Error(`Not found: ${paths.claudeJson}`);
    const config = JSON.parse(readFileSync(paths.claudeJson, 'utf-8'));
    if (!config.mcpServers?.['artifacts-mcp']) throw new Error('artifacts-mcp not in mcpServers');
    return 'artifacts-mcp registered';
  });

  // Session discovery
  if (cwd) {
    check('Project dir discovery', () => {
      const dirName = findProjectDirName(cwd);
      if (!dirName) throw new Error(`Cannot find project dir for: ${cwd}`);
      return dirName;
    });

    check('Current session found', () => {
      const session = findCurrentSession(cwd);
      if (!session) throw new Error(`No session found for: ${cwd}`);
      return `${session.sessionId.slice(0, 8)}... (${Math.round(session.size / 1024)}KB)`;
    });
  }

  // Snapshots
  check('Snapshots dir', () => {
    if (!existsSync(paths.snapshotsDir)) throw new Error('Not found');
    const files = readdirSync(paths.snapshotsDir).filter(f => f.endsWith('.jsonl'));
    return `${files.length} snapshot(s)`;
  });

  return results;
}
