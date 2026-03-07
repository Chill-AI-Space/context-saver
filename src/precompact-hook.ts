/**
 * PreCompact hook — fires before Claude's auto-compact.
 * 1. Outputs preservation instructions to stdout (added to compact prompt)
 * 2. Optionally extracts high-level artifacts via Gemini Flash
 */
import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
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

  // Get artifact summary for context
  const store = new ArtifactStore(input.session_id);
  const summary = store.getSummary();

  // Build preservation instructions based on what we know
  const instructions: string[] = [];

  instructions.push('IMPORTANT additional preservation instructions from artifacts-mcp:');
  instructions.push('');

  if (summary.total > 0) {
    instructions.push(`Session has ${summary.total} stored artifacts available via the "query_artifacts" MCP tool.`);
    instructions.push('After compaction, mention that artifacts are available for detailed recall.');
    instructions.push('');
  }

  instructions.push('Preserve with HIGH detail:');
  instructions.push('- ALL file paths with their purpose (what was modified and why)');
  instructions.push('- ALL error messages and stack traces verbatim');
  instructions.push('- ALL code snippets with file path and line numbers');
  instructions.push('- ALL architectural decisions with rationale');
  instructions.push('- ALL URLs, API endpoints, configuration values');
  instructions.push('- ALL shell commands that produced important results');
  instructions.push('- Variable names, function names, class names discussed');
  instructions.push('');
  instructions.push('For each file discussed, include: full path, key changes, and why.');
  instructions.push('Keep the last 3-5 user messages verbatim or near-verbatim.');

  // If we have file_path artifacts, list them explicitly
  const filePaths = store.query({ type: 'file_path', limit: 30 });
  if (filePaths.length > 0) {
    instructions.push('');
    instructions.push('Files referenced in this session (preserve these paths):');
    const unique = [...new Set(filePaths.map(a => a.content))];
    for (const fp of unique.slice(0, 30)) {
      instructions.push(`  - ${fp}`);
    }
  }

  const output = instructions.join('\n');
  debugLog(`Output ${output.length} chars, ${summary.total} artifacts, ${filePaths.length} file_paths`);

  // Output to stdout — becomes additional instructions for compact prompt
  process.stdout.write(output);
  process.exit(0);
}

main().catch(() => process.exit(0));
