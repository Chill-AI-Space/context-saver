import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ArtifactStore } from './store.ts';
import type { ArtifactType } from './types.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const LOG_DIR = join(HOME, '.config', 'artifacts-mcp', 'logs');
const DEBUG = process.env.ARTIFACTS_MCP_DEBUG === '1';

function mcpLog(msg: string): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(join(LOG_DIR, 'mcp-calls.log'), `[${ts}] ${msg}\n`);
  } catch {}
  process.stderr.write(`[artifacts-mcp] ${msg}\n`);
}

function debugLog(msg: string): void {
  if (!DEBUG) return;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(join(LOG_DIR, 'mcp-debug.log'), `[${ts}] ${msg}\n`);
  } catch {}
}

// MCP server doesn't receive session_id from Claude Code.
// Instead, we work with ALL sessions — the store queries across all active sessions.
// This is fine because artifacts are deduplicated and session-scoped by the hooks.

// Clean up expired sessions on startup
const cleaned = ArtifactStore.cleanup();
if (cleaned > 0) {
  mcpLog(`Cleaned up ${cleaned} expired session(s)`);
}

const server = new McpServer({
  name: 'artifacts-mcp',
  version: '1.0.0',
});

// ── store_artifact ──────────────────────────────────────────
server.tool(
  'store_artifact',
  'Store a session artifact for instant retrieval (~0.3ms). Use to preserve contacts with roles, decisions, important code snippets, and config context that would be lost after compaction.',
  {
    type: z.enum(['file_path', 'error', 'command', 'url', 'decision', 'code_snippet', 'config', 'contact', 'document', 'identifier', 'snapshot'])
      .describe('Artifact type'),
    content: z.string()
      .describe('The artifact content (file path, error message, code snippet, etc.)'),
    metadata: z.record(z.string()).optional()
      .describe('Optional key-value metadata (e.g., {file: "src/index.ts", line: "42"})'),
  },
  async ({ type, content, metadata }) => {
    mcpLog(`CALL store_artifact type=${type} content=${content.slice(0, 80)}`);
    const sessionId = ArtifactStore.findActiveSessionId() || 'manual';
    const store = new ArtifactStore(sessionId);
    const artifact = store.storeIfNew(type as ArtifactType, content, metadata || {});
    if (!artifact) {
      return { content: [{ type: 'text' as const, text: 'Duplicate artifact (already stored recently)' }] };
    }
    const all = ArtifactStore.getActiveArtifacts();
    return {
      content: [{
        type: 'text' as const,
        text: `Stored ${type} artifact (${all.length} total across session)`,
      }],
    };
  },
);

// ── query_artifacts ─────────────────────────────────────────
server.tool(
  'query_artifacts',
  'Instant search (~0.3ms) across all session artifacts: file paths, contacts, errors, commands, URLs, decisions, configs. Auto-collected from every tool call and user message. Use after compaction or anytime you need to recall session context.',
  {
    type: z.enum(['file_path', 'error', 'command', 'url', 'decision', 'code_snippet', 'config', 'contact', 'document', 'identifier', 'snapshot']).optional()
      .describe('Filter by artifact type'),
    query: z.string().optional()
      .describe('Text search query (searches content and metadata)'),
    limit: z.number().optional()
      .describe('Max results to return (default: 20)'),
  },
  async ({ type, query, limit }) => {
    mcpLog(`CALL query_artifacts type=${type || 'all'} query=${query || 'none'} limit=${limit || 20}`);

    let results = ArtifactStore.getActiveArtifacts();

    if (type) {
      results = results.filter(a => a.type === type);
    }
    if (query) {
      const q = query.toLowerCase();
      results = results.filter(a =>
        a.content.toLowerCase().includes(q) ||
        Object.values(a.metadata).some(v => v.toLowerCase().includes(q))
      );
    }

    const maxResults = limit || 20;
    results = results.slice(0, maxResults);

    mcpLog(`  → ${results.length} results`);
    if (results.length === 0) {
      return { content: [{ type: 'text' as const, text: 'No artifacts found matching query.' }] };
    }

    const lines = results.map(a => {
      const meta = Object.entries(a.metadata).map(([k, v]) => `${k}=${v}`).join(' ');
      const age = formatAge(a.created_at);
      return `[${a.type}] ${age} ${meta ? `(${meta}) ` : ''}${a.content}`;
    });

    return {
      content: [{
        type: 'text' as const,
        text: `Found ${results.length} artifact(s):\n\n${lines.join('\n')}`,
      }],
    };
  },
);

// ── get_session_summary ─────────────────────────────────────
server.tool(
  'get_session_summary',
  'Instant overview (~0.3ms) of all session artifacts grouped by type. Shows contacts, files, errors, commands, URLs, decisions collected throughout the session. Call this first after compaction.',
  {},
  async () => {
    mcpLog(`CALL get_session_summary`);

    const allArtifacts = ArtifactStore.getActiveArtifacts();

    const byType: Record<string, number> = {};
    const recentByType: Record<string, string[]> = {};

    for (const a of allArtifacts) {
      byType[a.type] = (byType[a.type] || 0) + 1;
    }

    for (const type of Object.keys(byType)) {
      const ofType = allArtifacts.filter(a => a.type === type).slice(0, 5);
      recentByType[type] = ofType.map(a => {
        const preview = a.content.length > 200 ? a.content.slice(0, 200) + '...' : a.content;
        return preview;
      });
    }

    mcpLog(`  → ${allArtifacts.length} artifacts, types: ${Object.entries(byType).map(([t,n]) => `${n} ${t}`).join(', ')}`);

    if (allArtifacts.length === 0) {
      return { content: [{ type: 'text' as const, text: 'No artifacts stored for this session.' }] };
    }

    const sections: string[] = [];
    sections.push(`Total: ${allArtifacts.length} artifacts\n`);

    for (const [type, count] of Object.entries(byType)) {
      sections.push(`## ${type} (${count})`);
      const recent = recentByType[type] || [];
      for (const preview of recent) {
        sections.push(`  - ${preview}`);
      }
      sections.push('');
    }

    return {
      content: [{
        type: 'text' as const,
        text: sections.join('\n'),
      }],
    };
  },
);

// ── get_snapshot_info ────────────────────────────────────────
const SNAPSHOT_DIR = join(HOME, '.config', 'artifacts-mcp', 'snapshots');

server.tool(
  'get_snapshot_info',
  'Check if a session JSONL snapshot exists (auto-saved safety net before context overload). Shows snapshot size, age, and how to restore.',
  {},
  async () => {
    mcpLog('CALL get_snapshot_info');

    try {
      mkdirSync(SNAPSHOT_DIR, { recursive: true });
      const files = readdirSync(SNAPSHOT_DIR).filter(f => f.endsWith('.jsonl'));

      if (files.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No snapshots found.' }] };
      }

      const snapshots = files.map(f => {
        const fullPath = join(SNAPSHOT_DIR, f);
        const stat = statSync(fullPath);
        const sessionId = f.replace('.jsonl', '');

        let state = { snapshotCount: 0, lastSnapshotSize: 0 };
        try {
          state = JSON.parse(readFileSync(join(SNAPSHOT_DIR, `${sessionId}.state.json`), 'utf-8'));
        } catch {}

        return {
          sessionId,
          sizeKB: Math.round(stat.size / 1024),
          age: formatAge(stat.mtimeMs),
          snapshotCount: state.snapshotCount,
        };
      }).sort((a, b) => b.sizeKB - a.sizeKB);

      const lines = snapshots.map(s =>
        `${s.sessionId.slice(0, 8)}... — ${s.sizeKB}KB, ${s.age}, ${s.snapshotCount} snapshots taken`
      );

      return {
        content: [{
          type: 'text' as const,
          text: `${snapshots.length} snapshot(s):\n\n${lines.join('\n')}\n\nTo restore: copy snapshot JSONL back to ~/.claude/projects/<project>/<session>.jsonl, then claude --resume <session-id>`,
        }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: `Error: ${err.message}` }] };
    }
  },
);

function formatAge(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  return `${Math.round(diff / 3_600_000)}h ago`;
}

// ── Start ───────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);

// Debug: log ALL MCP protocol messages (initialize, tools/list, etc.)
if (DEBUG) {
  const origSend = transport.send.bind(transport);
  transport.send = (msg: any) => {
    const s = JSON.stringify(msg);
    const method = msg.method || (msg.result?.serverInfo ? 'initialize/response' : msg.id ? `response:${msg.id}` : '?');
    debugLog(`→ OUT [${method}] ${s.slice(0, 800)}`);
    return origSend(msg);
  };

  const origOnMessage = transport.onmessage;
  if (origOnMessage) {
    transport.onmessage = (msg: any) => {
      const s = JSON.stringify(msg);
      const method = msg.method || `response:${msg.id || '?'}`;
      debugLog(`← IN  [${method}] ${s.slice(0, 800)}`);
      origOnMessage(msg);
    };
  }
  debugLog('Transport debug hooks installed');
}

mcpLog('MCP server started');
