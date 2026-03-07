import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ArtifactStore } from './store.ts';
import type { ArtifactType } from './types.ts';

// Session ID passed via env or arg
const SESSION_ID = process.env.CBP_SESSION_ID || process.argv[2] || 'unknown';

const store = new ArtifactStore(SESSION_ID);

// Clean up expired sessions on startup
const cleaned = ArtifactStore.cleanup();
if (cleaned > 0) {
  process.stderr.write(`[artifacts] Cleaned up ${cleaned} expired session(s)\n`);
}

const server = new McpServer({
  name: 'compact-by-parts-artifacts',
  version: '1.0.0',
});

// ── store_artifact ──────────────────────────────────────────
server.tool(
  'store_artifact',
  'Store a session artifact (file path, error, decision, code snippet, command, URL, config) for retrieval after context compaction',
  {
    type: z.enum(['file_path', 'error', 'command', 'url', 'decision', 'code_snippet', 'config'])
      .describe('Artifact type'),
    content: z.string()
      .describe('The artifact content (file path, error message, code snippet, etc.)'),
    metadata: z.record(z.string()).optional()
      .describe('Optional key-value metadata (e.g., {file: "src/index.ts", line: "42"})'),
  },
  async ({ type, content, metadata }) => {
    const artifact = store.storeIfNew(type as ArtifactType, content, metadata || {});
    if (!artifact) {
      return { content: [{ type: 'text' as const, text: 'Duplicate artifact (already stored recently)' }] };
    }
    const summary = store.getSummary();
    return {
      content: [{
        type: 'text' as const,
        text: `Stored ${type} artifact (${summary.total} total: ${Object.entries(summary.byType).map(([t, n]) => `${n} ${t}`).join(', ')})`,
      }],
    };
  },
);

// ── query_artifacts ─────────────────────────────────────────
server.tool(
  'query_artifacts',
  'Search session artifacts stored before context compaction. Use after compact to recover file paths, errors, decisions, code snippets, commands, URLs, and configs that were lost.',
  {
    type: z.enum(['file_path', 'error', 'command', 'url', 'decision', 'code_snippet', 'config']).optional()
      .describe('Filter by artifact type'),
    query: z.string().optional()
      .describe('Text search query (searches content and metadata)'),
    limit: z.number().optional()
      .describe('Max results to return (default: 20)'),
  },
  async ({ type, query, limit }) => {
    const results = store.query({
      type: type as ArtifactType | undefined,
      query: query || undefined,
      limit: limit || 20,
    });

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
  'Get a compact overview of all stored session artifacts grouped by type. Use to see what information is available after context compaction.',
  {},
  async () => {
    const summary = store.getSummary();

    if (summary.total === 0) {
      return { content: [{ type: 'text' as const, text: 'No artifacts stored for this session.' }] };
    }

    const sections: string[] = [];
    sections.push(`Total: ${summary.total} artifacts\n`);

    for (const [type, count] of Object.entries(summary.byType)) {
      sections.push(`## ${type} (${count})`);
      const recent = summary.recentByType[type] || [];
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

function formatAge(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  return `${Math.round(diff / 3_600_000)}h ago`;
}

// ── Start ───────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`[artifacts] MCP server started for session ${SESSION_ID}\n`);
