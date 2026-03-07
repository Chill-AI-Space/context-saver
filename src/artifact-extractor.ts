/**
 * Artifact extractor — runs as PostToolUse hook.
 * Deterministically extracts artifacts from tool results.
 * No LLM calls — pure parsing, very fast.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore } from './mcp-server/store.ts';
import type { ArtifactType } from './mcp-server/types.ts';
import { findSessionJsonl, paths } from './claude-paths.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const LOG_DIR = join(HOME, '.config', 'artifacts-mcp', 'logs');
const SNAPSHOT_DIR = paths.snapshotsDir;
const DEBUG = process.env.ARTIFACTS_MCP_DEBUG === '1';

// Snapshot every ~80K chars of JSONL growth (≈20K tokens buffer)
const SNAPSHOT_INTERVAL = 80_000;
// Don't bother snapshotting tiny sessions
const SNAPSHOT_MIN_SIZE = 200_000; // ~50K tokens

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
  // Claude Code provides these for context
  message_uuid?: string;
  tool_use_id?: string;
}

// ── Regex patterns ──────────────────────────────────────────

const URL_RE = /https?:\/\/[^\s"'<>)\]},]+/g;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?:\+\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{2,4}(?:[-.\s]?\d{2,4})?/g;
const TICKET_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;  // JIRA-123, PROJ-456
const IP_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d+)?\b/g;
const API_KEY_RE = /\b(AIza[A-Za-z0-9_-]{35}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{36}|xoxb-[A-Za-z0-9-]+)\b/g;
const ACCOUNT_ID_RE = /\b(?:account|org|project)[_-]?id[:\s=]+["']?([a-zA-Z0-9_-]{8,})["']?/gi;

const CONFIG_PATTERNS = [
  /\.env/, /\.json$/, /\.ya?ml$/, /\.toml$/, /\.ini$/, /\.conf$/,
  /config/, /settings/, /\.rc$/,
];

const DOC_EXTENSIONS = /\.(png|jpg|jpeg|gif|svg|webp|bmp|pdf|doc|docx|xls|xlsx|csv|pptx?|md|txt|html)$/i;

// Skip common false-positive emails
const EMAIL_SKIP = [
  'example.com', '@types', '@modelcontextprotocol', '@anthropic',
  'noreply', '@users.noreply', '.png', '.jpg', '.svg',
];

const PHONE_FALSE_POSITIVES = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|^\d{4}-\d{2}-\d{2}|^\d+\.\d+\.\d+/;

function extractUrls(text: string): string[] {
  const matches = text.match(URL_RE) || [];
  return [...new Set(matches.map(u => u.replace(/[.,;:!?)}\]]+$/, '')))];
}

function extractEmails(text: string): string[] {
  const matches = text.match(EMAIL_RE) || [];
  return [...new Set(matches)].filter(e =>
    !EMAIL_SKIP.some(skip => e.includes(skip))
  );
}

function extractPhones(text: string): string[] {
  const matches = text.match(PHONE_RE) || [];
  return [...new Set(matches)]
    .map(p => p.trim())
    .filter(p => {
      // Must have at least 7 digits
      const digits = p.replace(/\D/g, '');
      if (digits.length < 7 || digits.length > 15) return false;
      // Skip IPs, dates, version numbers
      if (PHONE_FALSE_POSITIVES.test(p)) return false;
      return true;
    });
}

function extractTickets(text: string): string[] {
  const matches = text.match(TICKET_RE) || [];
  return [...new Set(matches)].filter(t =>
    !['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'HTTP', 'UTF', 'SHA', 'RSA', 'AES'].includes(t.split('-')[0])
    && t.length < 20
  );
}

function extractIPs(text: string): string[] {
  const matches = text.match(IP_RE) || [];
  return [...new Set(matches)].filter(ip =>
    !ip.startsWith('0.') && !ip.startsWith('127.0.0') && ip !== '0.0.0.0'
  );
}

function extractApiKeys(text: string): { masked: string; type: string }[] {
  const matches = text.match(API_KEY_RE) || [];
  return [...new Set(matches)].map(key => {
    const prefix = key.slice(0, 8);
    const suffix = key.slice(-4);
    let type = 'unknown';
    if (key.startsWith('AIza')) type = 'google';
    else if (key.startsWith('sk-')) type = 'openai';
    else if (key.startsWith('ghp_')) type = 'github';
    else if (key.startsWith('xoxb-')) type = 'slack';
    return { masked: `${prefix}...${suffix}`, type };
  });
}

function extractAccountIds(text: string): string[] {
  const results: string[] = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(ACCOUNT_ID_RE.source, ACCOUNT_ID_RE.flags);
  while ((m = re.exec(text)) !== null) {
    if (m[1]) results.push(m[1]);
  }
  return [...new Set(results)].slice(0, 5);
}

function isConfigFile(path: string): boolean {
  return CONFIG_PATTERNS.some(p => p.test(path));
}

// ── Main extraction ─────────────────────────────────────────

export function extractArtifacts(input: HookInput): { type: ArtifactType; content: string; metadata: Record<string, string> }[] {
  const artifacts: { type: ArtifactType; content: string; metadata: Record<string, string> }[] = [];
  const tool = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const output = input.tool_output || '';
  const exitCode = input.tool_exit_code;

  // Combined text for entity extraction
  const allText = `${output} ${toolInput.command || ''} ${toolInput.content || ''} ${toolInput.description || ''}`;

  // Context reference — helps LLM enrichment find the original conversation spot
  const contextRef: Record<string, string> = {};
  if (input.message_uuid) contextRef.message_uuid = input.message_uuid;
  if (input.tool_use_id) contextRef.tool_use_id = input.tool_use_id;
  contextRef.timestamp = String(Date.now());

  // ── File operations: Write, Edit, Read ──
  if (tool === 'Write' || tool === 'Edit' || tool === 'Read' || tool === 'MultiEdit') {
    const filePath = toolInput.file_path || toolInput.path || '';
    if (filePath) {
      const meta: Record<string, string> = { tool, ...contextRef };

      if (tool === 'Edit' && toolInput.old_string) {
        meta.action = 'edit';
        meta.changed_from = String(toolInput.old_string).slice(0, 100);
        meta.changed_to = String(toolInput.new_string || '').slice(0, 100);
        if (toolInput.replace_all) meta.replace_all = 'true';
      } else if (tool === 'Write') {
        meta.action = 'write';
        const content = String(toolInput.content || '');
        meta.size = String(content.length);
        const firstLine = content.split('\n').find(l => l.trim() && !l.startsWith('#!'))?.trim().slice(0, 100);
        if (firstLine) meta.first_line = firstLine;
      } else {
        meta.action = 'read';
      }

      artifacts.push({ type: 'file_path', content: filePath, metadata: meta });

      if (isConfigFile(filePath) && (tool === 'Write' || tool === 'Edit')) {
        artifacts.push({
          type: 'config',
          content: `Modified config: ${filePath}`,
          metadata: { file: filePath, tool },
        });
      }

      // Documents (images, PDFs, etc.)
      if (DOC_EXTENSIONS.test(filePath)) {
        const ext = filePath.match(DOC_EXTENSIONS)?.[1]?.toLowerCase() || '';
        const description = output ? output.slice(0, 500) : '';
        artifacts.push({
          type: 'document',
          content: filePath,
          metadata: {
            format: ext,
            ...(description ? { description } : {}),
          },
        });
      }
    }
  }

  // ── Bash commands ──
  if (tool === 'Bash') {
    const cmd = toolInput.command || '';
    if (cmd && cmd.length < 2000) {
      const cmdMeta: Record<string, string> = { exit_code: String(exitCode ?? '?'), ...contextRef };
      if (toolInput.description) {
        cmdMeta.description = String(toolInput.description).slice(0, 200);
      }
      artifacts.push({ type: 'command', content: cmd, metadata: cmdMeta });
    }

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
    const paths = output.split('\n').filter(l => l.trim() && l.startsWith('/')).slice(0, 20);
    for (const p of paths) {
      artifacts.push({
        type: 'file_path',
        content: p.trim(),
        metadata: { tool, discovered: 'true' },
      });
    }
  }

  // ── URLs ──
  if (output) {
    const urls = extractUrls(output);
    for (const url of urls.slice(0, 10)) {
      if (url.length > 500) continue;
      artifacts.push({ type: 'url', content: url, metadata: { source_tool: tool, ...contextRef } });
    }
  }

  // ── Contacts: emails ──
  const emails = extractEmails(allText);
  for (const email of emails.slice(0, 5)) {
    artifacts.push({
      type: 'contact',
      content: email,
      metadata: { kind: 'email', source_tool: tool, ...contextRef },
    });
  }

  // ── Contacts: phone numbers ──
  const phones = extractPhones(allText);
  for (const phone of phones.slice(0, 3)) {
    artifacts.push({
      type: 'contact',
      content: phone,
      metadata: { kind: 'phone', source_tool: tool, ...contextRef },
    });
  }

  // ── Identifiers: tickets ──
  const tickets = extractTickets(allText);
  for (const ticket of tickets.slice(0, 5)) {
    artifacts.push({
      type: 'identifier',
      content: ticket,
      metadata: { kind: 'ticket', source_tool: tool, ...contextRef },
    });
  }

  // ── Identifiers: IP addresses ──
  const ips = extractIPs(allText);
  for (const ip of ips.slice(0, 5)) {
    artifacts.push({
      type: 'identifier',
      content: ip,
      metadata: { kind: 'ip_address', source_tool: tool, ...contextRef },
    });
  }

  // ── Identifiers: API keys (masked) ──
  const apiKeys = extractApiKeys(allText);
  for (const key of apiKeys.slice(0, 3)) {
    artifacts.push({
      type: 'identifier',
      content: key.masked,
      metadata: { kind: 'api_key', service: key.type, source_tool: tool, ...contextRef },
    });
  }

  // ── Identifiers: account/user/project IDs ──
  const accountIds = extractAccountIds(allText);
  for (const id of accountIds) {
    artifacts.push({
      type: 'identifier',
      content: id,
      metadata: { kind: 'account_id', source_tool: tool, ...contextRef },
    });
  }

  return artifacts;
}

// ── Session JSONL snapshot (rolling safety net) ──

interface SnapshotState {
  lastSnapshotSize: number;
  snapshotCount: number;
  sessionId: string;
}

function maybeSnapshot(sessionId: string): void {
  try {
    mkdirSync(SNAPSHOT_DIR, { recursive: true });

    const jsonlPath = findSessionJsonl(sessionId);
    if (!jsonlPath) return;

    const fileSize = statSync(jsonlPath).size;
    if (fileSize < SNAPSHOT_MIN_SIZE) return;

    // Read rolling state
    const stateFile = join(SNAPSHOT_DIR, `${sessionId}.state.json`);
    let state: SnapshotState = { lastSnapshotSize: 0, snapshotCount: 0, sessionId };
    try { state = JSON.parse(readFileSync(stateFile, 'utf-8')); } catch {}

    if (fileSize - state.lastSnapshotSize < SNAPSHOT_INTERVAL) return;

    // Rolling: overwrite previous snapshot
    const snapshotPath = join(SNAPSHOT_DIR, `${sessionId}.jsonl`);
    copyFileSync(jsonlPath, snapshotPath);

    state.lastSnapshotSize = fileSize;
    state.snapshotCount++;
    writeFileSync(stateFile, JSON.stringify(state));

    // Write latest.json for cclaude.sh auto-restore
    writeFileSync(join(SNAPSHOT_DIR, 'latest.json'), JSON.stringify({
      sessionId,
      snapshotPath,
      jsonlPath,
      snapshotSize: fileSize,
      timestamp: Date.now(),
    }));

    debugLog(`Snapshot #${state.snapshotCount} saved (JSONL: ${(fileSize / 1024).toFixed(0)}KB)`);
  } catch (err: any) {
    debugLog(`Snapshot error: ${err.message}`);
  }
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

  // Rolling snapshot: check if session JSONL grew enough to save a new backup
  maybeSnapshot(input.session_id);

  process.exit(0);
}

main().catch(() => process.exit(0));
