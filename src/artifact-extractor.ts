/**
 * Artifact extractor — runs as PostToolUse hook.
 * Deterministically extracts artifacts from tool results.
 * No LLM calls — pure parsing, very fast.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore } from './mcp-server/store.ts';
import type { ArtifactType } from './mcp-server/types.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const LOG_DIR = join(HOME, '.config', 'artifacts-mcp', 'logs');
const DEBUG = process.env.ARTIFACTS_MCP_DEBUG === '1';

function debugLog(msg: string): void {
  if (!DEBUG) return;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(join(LOG_DIR, 'extractor.log'), `[${ts}] ${msg}\n`);
  } catch {}
}

interface HookInput {
  session_id: string;
  hook_event_name: string;
  tool_name?: string;
  tool_input?: Record<string, any>;
  tool_output?: string;
  tool_exit_code?: number;
}

// URL regex — matches http(s) URLs
const URL_RE = /https?:\/\/[^\s"'<>)\]},]+/g;

// Config file patterns
const CONFIG_PATTERNS = [
  /\.env/, /\.json$/, /\.ya?ml$/, /\.toml$/, /\.ini$/, /\.conf$/,
  /config/, /settings/, /\.rc$/,
];

function extractUrls(text: string): string[] {
  const matches = text.match(URL_RE) || [];
  // Deduplicate and clean trailing punctuation
  return [...new Set(matches.map(u => u.replace(/[.,;:!?)}\]]+$/, '')))];
}

function isConfigFile(path: string): boolean {
  return CONFIG_PATTERNS.some(p => p.test(path));
}

export function extractArtifacts(input: HookInput): { type: ArtifactType; content: string; metadata: Record<string, string> }[] {
  const artifacts: { type: ArtifactType; content: string; metadata: Record<string, string> }[] = [];
  const tool = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const output = input.tool_output || '';
  const exitCode = input.tool_exit_code;

  // ── File operations: Write, Edit, Read ──
  if (tool === 'Write' || tool === 'Edit' || tool === 'Read' || tool === 'MultiEdit') {
    const filePath = toolInput.file_path || toolInput.path || '';
    if (filePath) {
      const meta: Record<string, string> = { tool };

      if (tool === 'Edit' && toolInput.old_string) {
        meta.action = 'edit';
        // Save a compact diff: what changed
        const oldSnip = String(toolInput.old_string).slice(0, 100);
        const newSnip = String(toolInput.new_string || '').slice(0, 100);
        meta.changed_from = oldSnip;
        meta.changed_to = newSnip;
        if (toolInput.replace_all) meta.replace_all = 'true';
      } else if (tool === 'Write') {
        meta.action = 'write';
        const content = String(toolInput.content || '');
        meta.size = String(content.length);
        // First meaningful line as hint
        const firstLine = content.split('\n').find(l => l.trim() && !l.startsWith('#!'))?.trim().slice(0, 100);
        if (firstLine) meta.first_line = firstLine;
      } else {
        meta.action = 'read';
      }

      artifacts.push({ type: 'file_path', content: filePath, metadata: meta });

      // Config file detection
      if (isConfigFile(filePath) && (tool === 'Write' || tool === 'Edit')) {
        artifacts.push({
          type: 'config',
          content: `Modified config: ${filePath}`,
          metadata: { file: filePath, tool },
        });
      }
    }
  }

  // ── Bash commands ──
  if (tool === 'Bash') {
    const cmd = toolInput.command || '';
    if (cmd && cmd.length < 2000) {
      const cmdMeta: Record<string, string> = { exit_code: String(exitCode ?? '?') };
      // Claude provides a description of what the command does
      if (toolInput.description) {
        cmdMeta.description = String(toolInput.description).slice(0, 200);
      }
      artifacts.push({
        type: 'command',
        content: cmd,
        metadata: cmdMeta,
      });
    }

    // Failed command → error artifact
    if (exitCode !== undefined && exitCode !== 0 && output) {
      const errorContent = output.length > 3000 ? output.slice(-3000) : output;
      artifacts.push({
        type: 'error',
        content: `Command failed (exit ${exitCode}): ${cmd}\n${errorContent}`,
        metadata: { exit_code: String(exitCode), command: cmd.slice(0, 200) },
      });
    }
  }

  // ── Glob/Grep — file discovery ──
  if (tool === 'Glob' || tool === 'Grep') {
    // Extract file paths from output (one per line typically)
    const paths = output.split('\n').filter(l => l.trim() && l.startsWith('/')).slice(0, 20);
    for (const p of paths) {
      artifacts.push({
        type: 'file_path',
        content: p.trim(),
        metadata: { tool, discovered: 'true' },
      });
    }
  }

  // ── Extract URLs from any tool output ──
  if (output) {
    const urls = extractUrls(output);
    for (const url of urls.slice(0, 10)) {
      // Skip very long URLs (base64, data URIs)
      if (url.length > 500) continue;
      artifacts.push({
        type: 'url',
        content: url,
        metadata: { source_tool: tool },
      });
    }
  }

  return artifacts;
}

// ── Main: runs as PostToolUse hook ──
async function main() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  if (!raw.trim()) process.exit(0);

  let input: HookInput;
  try {
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  if (!input.session_id || input.hook_event_name !== 'PostToolUse') {
    debugLog(`skip: event=${input.hook_event_name} session=${input.session_id || 'none'}`);
    process.exit(0);
  }

  debugLog(`tool=${input.tool_name} session=${input.session_id.slice(0, 8)}`);

  const store = new ArtifactStore(input.session_id);
  const artifacts = extractArtifacts(input);

  let stored = 0;
  for (const a of artifacts) {
    const result = store.storeIfNew(a.type, a.content, a.metadata);
    if (result) stored++;
  }

  debugLog(`  extracted=${artifacts.length} stored=${stored} (${artifacts.map(a => a.type).join(',')})`);

  // Exit silently — PostToolUse hooks shouldn't produce output
  process.exit(0);
}

main().catch(() => process.exit(0));
