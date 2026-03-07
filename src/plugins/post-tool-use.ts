/**
 * artifacts-mcp PostToolUse plugin for claude-hooks.
 * Extracts artifacts from tool results + rolling JSONL snapshot.
 */
import { ArtifactStore } from '../mcp-server/store.ts';
import { extractArtifacts } from '../artifact-extractor.ts';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const LOG_DIR = join(HOME, '.config', 'artifacts-mcp', 'logs');
const DEBUG = process.env.ARTIFACTS_MCP_DEBUG === '1';

function debugLog(msg: string): void {
  if (!DEBUG) return;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, 'extractor.log'), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

export default {
  name: 'artifacts-mcp-extractor',
  version: '0.1.0',
  run(input: { session_id: string; hook_event_name: string; tool_name?: string; tool_input?: Record<string, any>; tool_output?: string; tool_exit_code?: number; message_uuid?: string; tool_use_id?: string }) {
    if (!input.session_id || input.hook_event_name !== 'PostToolUse') return;

    debugLog(`tool=${input.tool_name} session=${input.session_id.slice(0, 8)}`);

    const store = new ArtifactStore(input.session_id);
    const artifacts = extractArtifacts(input);

    let stored = 0;
    for (const a of artifacts) {
      const result = store.storeIfNew(a.type, a.content, a.metadata);
      if (result) stored++;
    }

    debugLog(`  extracted=${artifacts.length} stored=${stored} (${artifacts.map(a => a.type).join(',')})`);
  },
};
