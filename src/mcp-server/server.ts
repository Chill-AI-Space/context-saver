import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
    metadata: z.string().optional()
      .describe('Optional JSON object with key-value metadata, e.g. {"file":"src/index.ts","line":"42"}'),
  },
  async ({ type, content, metadata }) => {
    mcpLog(`CALL store_artifact type=${type} content=${content.slice(0, 80)}`);
    let metaObj: Record<string, string> = {};
    if (metadata) {
      try { metaObj = JSON.parse(metadata); } catch {}
    }
    const sessionId = ArtifactStore.findActiveSessionId() || 'manual';
    const store = new ArtifactStore(sessionId);
    const artifact = store.storeIfNew(type as ArtifactType, content, metaObj);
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

// ── get_artifact_context ──────────────────────────────────────
server.tool(
  'get_artifact_context',
  'Retrieve the original conversation context around an artifact. Returns ~5 messages before and after the tool call or user message where this artifact appeared. Use when an artifact content is not self-explanatory.',
  {
    artifact_id: z.string().describe('The artifact UUID (from query_artifacts results)'),
  },
  async ({ artifact_id }) => {
    mcpLog(`CALL get_artifact_context id=${artifact_id}`);

    // Find the artifact across all sessions
    const allArtifacts = ArtifactStore.getActiveArtifacts();
    const artifact = allArtifacts.find(a => a.id === artifact_id);

    if (!artifact) {
      return { content: [{ type: 'text' as const, text: 'Artifact not found.' }] };
    }

    const sessionId = artifact.session_id;
    const timestamp = artifact.metadata.timestamp ? Number(artifact.metadata.timestamp) : artifact.created_at;
    const toolUseId = artifact.metadata.tool_use_id || '';

    // Find the session transcript
    const PROJECTS_DIR = join(HOME, '.claude', 'projects');
    let transcriptPath: string | null = null;

    try {
      const dirs = readdirSync(PROJECTS_DIR);
      for (const dir of dirs) {
        const candidate = join(PROJECTS_DIR, dir, `${sessionId}.jsonl`);
        if (existsSync(candidate)) {
          transcriptPath = candidate;
          break;
        }
      }
    } catch {}

    if (!transcriptPath) {
      // Return what we have from metadata
      const meta = Object.entries(artifact.metadata)
        .filter(([k]) => !['timestamp', 'tool_use_id', 'message_uuid'].includes(k))
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
      return {
        content: [{
          type: 'text' as const,
          text: `Transcript not found for session ${sessionId.slice(0, 8)}.\n\nArtifact: [${artifact.type}] ${artifact.content}\nMetadata: ${meta || 'none'}\nCreated: ${new Date(artifact.created_at).toISOString()}`,
        }],
      };
    }

    // Read transcript and find context around the artifact
    try {
      const lines = readFileSync(transcriptPath, 'utf-8').split('\n').filter(l => l.trim());
      const messages: { index: number; type: string; role: string; preview: string; ts: number }[] = [];

      let matchIndex = -1;

      for (let i = 0; i < lines.length; i++) {
        let obj: any;
        try { obj = JSON.parse(lines[i]); } catch { continue; }

        const msgType = obj.type || '';
        const content = obj.message?.content;
        let preview = '';
        let ts = obj.timestamp || 0;

        if (typeof content === 'string') {
          preview = content.slice(0, 300);
        } else if (Array.isArray(content)) {
          // Check for matching tool_use_id
          for (const part of content) {
            if (toolUseId && (part.id === toolUseId || part.tool_use_id === toolUseId)) {
              matchIndex = messages.length;
            }
            if (part.type === 'text') {
              preview += (preview ? ' | ' : '') + (part.text || '').slice(0, 200);
            }
            if (part.type === 'tool_use') {
              preview += (preview ? ' | ' : '') + `[${part.name}] ${JSON.stringify(part.input || {}).slice(0, 100)}`;
            }
            if (part.type === 'tool_result') {
              const text = Array.isArray(part.content)
                ? part.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(' ')
                : String(part.content || '');
              preview += (preview ? ' | ' : '') + `[result] ${text.slice(0, 200)}`;
            }
          }
        }

        if (preview) {
          messages.push({ index: i, type: msgType, role: msgType, preview, ts });
        }

        // Fallback: match by timestamp proximity (within 2 seconds)
        if (matchIndex === -1 && ts && Math.abs(ts - timestamp) < 2000) {
          matchIndex = messages.length - 1;
        }
      }

      if (matchIndex === -1) {
        // Last resort: find closest timestamp
        let closestDist = Infinity;
        for (let i = 0; i < messages.length; i++) {
          const dist = Math.abs(messages[i].ts - timestamp);
          if (dist < closestDist) {
            closestDist = dist;
            matchIndex = i;
          }
        }
      }

      // Extract window around match
      const windowSize = 5;
      const start = Math.max(0, matchIndex - windowSize);
      const end = Math.min(messages.length, matchIndex + windowSize + 1);
      const window = messages.slice(start, end);

      const contextLines = window.map((m, i) => {
        const marker = (start + i) === matchIndex ? '>>>' : '   ';
        return `${marker} [${m.role}] ${m.preview}`;
      });

      return {
        content: [{
          type: 'text' as const,
          text: `Context for [${artifact.type}] ${artifact.content.slice(0, 100)}:\n\n${contextLines.join('\n\n')}`,
        }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text' as const, text: `Error reading transcript: ${err.message}` }] };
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
