/**
 * artifacts-mcp PreCompact plugin for claude-hooks.
 * 1. Enriches raw artifacts via Gemini Flash (adds descriptions)
 * 2. Returns preservation instructions (runner outputs to stdout)
 *
 * NOTE: PreCompact plugins can return a string — the runner should
 * collect these and output them to stdout for Claude's compact prompt.
 * For now, we write directly to stdout since the runner doesn't
 * handle return values yet.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore } from '../mcp-server/store.ts';
import { enrichArtifacts } from '../enrichment.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const LOG_DIR = join(HOME, '.config', 'artifacts-mcp', 'logs');

function debugLog(msg: string): void {
  if (process.env.ARTIFACTS_MCP_DEBUG !== '1') return;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, 'precompact.log'), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

export default {
  name: 'artifacts-mcp-precompact',
  version: '0.1.0',
  async run(input: { session_id: string; hook_event_name: string; transcript_path?: string }) {
    if (!input.session_id || input.hook_event_name !== 'PreCompact') return;

    debugLog(`PreCompact fired for session ${input.session_id.slice(0, 8)}`);

    // Step 1: Enrich artifacts with Gemini Flash
    if (input.transcript_path) {
      try {
        const result = await enrichArtifacts(input.session_id, input.transcript_path);
        debugLog(`Enrichment: ${result.enriched}/${result.total} enriched${result.error ? ` (error: ${result.error})` : ''}`);
      } catch (err: any) {
        debugLog(`Enrichment failed: ${err.message}`);
      }
    }

    // Step 2: Build preservation instructions
    const store = new ArtifactStore(input.session_id);
    const summary = store.getSummary();

    const instructions: string[] = [];

    instructions.push('IMPORTANT: Session artifacts are available via the "artifacts-mcp" MCP server.');
    instructions.push('After compaction, immediately call get_session_summary to recover lost context.');
    instructions.push('');

    if (summary.total > 0) {
      instructions.push(`${summary.total} artifacts stored: ${Object.entries(summary.byType).map(([t, n]) => `${n} ${t}`).join(', ')}`);
      instructions.push('');
    }

    instructions.push('Preserve with HIGH detail:');
    instructions.push('- ALL file paths with purpose');
    instructions.push('- ALL error messages verbatim');
    instructions.push('- ALL contacts (names, emails, roles)');
    instructions.push('- ALL architectural decisions with rationale');
    instructions.push('- ALL URLs, credentials context, configuration');
    instructions.push('- Keep last 3-5 user messages near-verbatim');

    // List enriched contacts
    const contacts = store.query({ type: 'contact', limit: 20 });
    if (contacts.length > 0) {
      instructions.push('');
      instructions.push('Contacts in this session:');
      for (const c of contacts) {
        const desc = c.metadata.description || c.metadata.kind || '';
        instructions.push(`  - ${c.content}${desc ? ` — ${desc}` : ''}`);
      }
    }

    // List file paths
    const filePaths = store.query({ type: 'file_path', limit: 30 });
    if (filePaths.length > 0) {
      instructions.push('');
      instructions.push('Files referenced:');
      const unique = [...new Set(filePaths.map(a => {
        const desc = a.metadata.description || '';
        return desc ? `${a.content} — ${desc}` : a.content;
      }))];
      for (const fp of unique.slice(0, 30)) {
        instructions.push(`  - ${fp}`);
      }
    }

    const output = instructions.join('\n');
    debugLog(`Output ${output.length} chars`);

    // Write to stdout for PreCompact hook
    process.stdout.write(output);
  },
};
