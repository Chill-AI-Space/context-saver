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

// ── Regex patterns ──────────────────────────────────────────

const URL_RE = /https?:\/\/[^\s"'<>)\]},]+/g;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const TICKET_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;  // JIRA-123, PROJ-456
const IP_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d+)?\b/g;
const API_KEY_RE = /\b(AIza[A-Za-z0-9_-]{35}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{36}|xoxb-[A-Za-z0-9-]+)\b/g;

const CONFIG_PATTERNS = [
  /\.env/, /\.json$/, /\.ya?ml$/, /\.toml$/, /\.ini$/, /\.conf$/,
  /config/, /settings/, /\.rc$/,
];

// Known tools/services — extract when mentioned in output
const TOOL_PATTERNS = [
  /\b(docker|kubernetes|k8s|nginx|redis|postgres|postgresql|mysql|mongodb|sqlite)\b/i,
  /\b(aws|gcp|azure|vercel|netlify|heroku|cloudflare|supabase|firebase)\b/i,
  /\b(react|vue|angular|svelte|next\.?js|nuxt|express|fastify|django|flask|rails)\b/i,
  /\b(webpack|vite|esbuild|rollup|turbopack|bun|deno)\b/i,
  /\b(jest|vitest|playwright|cypress|mocha|pytest)\b/i,
  /\b(prisma|drizzle|typeorm|sequelize|knex)\b/i,
  /\b(tailwind|shadcn|mui|chakra)\b/i,
  /\b(graphql|grpc|websocket|oauth|jwt)\b/i,
  /\b(s3|ec2|lambda|rds|dynamodb|sqs|sns|cloudfront)\b/i,
  /\b(stripe|twilio|sendgrid|openai|anthropic|gemini)\b/i,
];

function extractUrls(text: string): string[] {
  const matches = text.match(URL_RE) || [];
  return [...new Set(matches.map(u => u.replace(/[.,;:!?)}\]]+$/, '')))];
}

function extractEmails(text: string): string[] {
  const matches = text.match(EMAIL_RE) || [];
  return [...new Set(matches)].filter(e =>
    // Skip common false positives
    !e.endsWith('.png') && !e.endsWith('.jpg') && !e.includes('example.com')
    && !e.includes('@types') && !e.includes('@modelcontextprotocol')
    && !e.includes('@anthropic') && !e.includes('noreply')
  );
}

function extractTickets(text: string): string[] {
  const matches = text.match(TICKET_RE) || [];
  return [...new Set(matches)].filter(t =>
    // Skip common false positives (HTTP methods, common prefixes)
    !['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'].includes(t.split('-')[0])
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

function extractToolMentions(text: string): string[] {
  const found = new Set<string>();
  for (const pattern of TOOL_PATTERNS) {
    const matches = text.match(pattern);
    if (matches) {
      for (const m of matches) found.add(m.toLowerCase());
    }
  }
  return [...found];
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

  // ── File operations: Write, Edit, Read ──
  if (tool === 'Write' || tool === 'Edit' || tool === 'Read' || tool === 'MultiEdit') {
    const filePath = toolInput.file_path || toolInput.path || '';
    if (filePath) {
      const meta: Record<string, string> = { tool };

      if (tool === 'Edit' && toolInput.old_string) {
        meta.action = 'edit';
        const oldSnip = String(toolInput.old_string).slice(0, 100);
        const newSnip = String(toolInput.new_string || '').slice(0, 100);
        meta.changed_from = oldSnip;
        meta.changed_to = newSnip;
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
    }
  }

  // ── Bash commands ──
  if (tool === 'Bash') {
    const cmd = toolInput.command || '';
    if (cmd && cmd.length < 2000) {
      const cmdMeta: Record<string, string> = { exit_code: String(exitCode ?? '?') };
      if (toolInput.description) {
        cmdMeta.description = String(toolInput.description).slice(0, 200);
      }
      artifacts.push({ type: 'command', content: cmd, metadata: cmdMeta });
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
    const paths = output.split('\n').filter(l => l.trim() && l.startsWith('/')).slice(0, 20);
    for (const p of paths) {
      artifacts.push({
        type: 'file_path',
        content: p.trim(),
        metadata: { tool, discovered: 'true' },
      });
    }
  }

  // ── Images (screenshots, diagrams) ──
  if (tool === 'Read' && output) {
    const filePath = toolInput.file_path || '';
    if (/\.(png|jpg|jpeg|gif|svg|webp|bmp)$/i.test(filePath)) {
      // Claude describes images when reading them — capture the description
      const description = output.slice(0, 500);
      artifacts.push({
        type: 'image',
        content: filePath,
        metadata: { description },
      });
    }
  }

  // ── Extract URLs from any tool output ──
  if (output) {
    const urls = extractUrls(output);
    for (const url of urls.slice(0, 10)) {
      if (url.length > 500) continue;
      artifacts.push({
        type: 'url',
        content: url,
        metadata: { source_tool: tool },
      });
    }
  }

  // ── Extract emails ──
  const emails = extractEmails(allText);
  for (const email of emails.slice(0, 5)) {
    artifacts.push({
      type: 'email',
      content: email,
      metadata: { source_tool: tool },
    });
  }

  // ── Extract ticket/issue numbers (JIRA-123, etc) ──
  const tickets = extractTickets(allText);
  for (const ticket of tickets.slice(0, 5)) {
    artifacts.push({
      type: 'identifier',
      content: ticket,
      metadata: { kind: 'ticket', source_tool: tool },
    });
  }

  // ── Extract IP addresses ──
  const ips = extractIPs(allText);
  for (const ip of ips.slice(0, 5)) {
    artifacts.push({
      type: 'identifier',
      content: ip,
      metadata: { kind: 'ip_address', source_tool: tool },
    });
  }

  // ── Extract API keys (masked) ──
  const apiKeys = extractApiKeys(allText);
  for (const key of apiKeys.slice(0, 3)) {
    artifacts.push({
      type: 'identifier',
      content: key.masked,
      metadata: { kind: 'api_key', service: key.type, source_tool: tool },
    });
  }

  // ── Extract tool/service mentions ──
  if (output.length > 20) {
    const tools = extractToolMentions(allText);
    for (const t of tools.slice(0, 5)) {
      artifacts.push({
        type: 'tool_mention',
        content: t,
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
