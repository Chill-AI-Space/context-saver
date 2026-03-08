/**
 * PreCompact hook — fires before Claude's auto-compact.
 * Outputs preservation instructions to stdout (added to compact prompt).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore } from './mcp-server/store.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const LOG_DIR = join(HOME, '.config', 'artifacts-mcp', 'logs');

function debugLog(msg: string): void {
  if (process.env.ARTIFACTS_MCP_DEBUG !== '1') return;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(join(LOG_DIR, 'precompact.log'), `[${ts}] ${msg}\n`);
  } catch {}
}

interface HookInput {
  session_id: string;
  transcript_path: string;
  hook_event_name: string;
  trigger: string;
  custom_instructions: string | null;
}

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

  if (input.hook_event_name !== 'PreCompact') process.exit(0);

  debugLog(`PreCompact fired for session ${input.session_id.slice(0, 8)}`);

  const store = new ArtifactStore(input.session_id);
  const summary = store.getSummary();

  const instructions: string[] = [];

  instructions.push('IMPORTANT: Session artifacts are available via the "artifacts-mcp" MCP server.');
  instructions.push('After compaction, call get_session_summary to recover lost context.');
  instructions.push('For any artifact that needs context, call get_artifact_context with its ID.');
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

  // List contacts
  const contacts = store.query({ type: 'contact', limit: 20 });
  if (contacts.length > 0) {
    instructions.push('');
    instructions.push('Contacts in this session:');
    for (const c of contacts) {
      instructions.push(`  - ${c.content} (${c.metadata.kind || 'unknown'})`);
    }
  }

  // List file paths (unique)
  const filePaths = store.query({ type: 'file_path', limit: 30 });
  if (filePaths.length > 0) {
    instructions.push('');
    instructions.push('Files referenced:');
    const unique = [...new Set(filePaths.map(a => a.content))];
    for (const fp of unique.slice(0, 30)) {
      instructions.push(`  - ${fp}`);
    }
  }

  const output = instructions.join('\n');
  debugLog(`Output ${output.length} chars`);

  process.stdout.write(output);
  process.exit(0);
}

main().catch(() => process.exit(0));
