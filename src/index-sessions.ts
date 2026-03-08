/**
 * Session indexer — scans all Claude Code session JSONL transcripts
 * and extracts artifacts using the same logic as the PostToolUse hook.
 *
 * Usage: node --experimental-strip-types src/index-sessions.ts [--force]
 */
import { readdirSync, readFileSync, statSync, existsSync, createReadStream } from 'node:fs';
import { join, basename } from 'node:path';
import { createInterface } from 'node:readline';
import { extractArtifacts } from './artifact-extractor.ts';
import { ArtifactStore } from './mcp-server/store.ts';
import { paths } from './claude-paths.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const SESSIONS_DIR = join(HOME, '.config', 'artifacts-mcp', 'sessions');

// ── User input extraction (same patterns as user-input-extractor.ts) ──

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?:\+\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{2,4}(?:[-.\s]?\d{2,4})?/g;
const URL_RE = /https?:\/\/[^\s"'<>)\]},]+/g;
const TICKET_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const MONEY_RE = /[$€£]\s?\d[\d,]*(?:\.\d{2})?|\d[\d,]*(?:\.\d{2})?\s?(?:USD|EUR|RUB|руб)/gi;

const EMAIL_SKIP = ['example.com', '@types', 'noreply', '.png', '.jpg'];
const TICKET_SKIP = new Set(['GET', 'POST', 'PUT', 'DELETE', 'HTTP', 'UTF', 'SHA', 'RSA', 'HEAD', 'OPTIONS', 'PATCH', 'CSS', 'HTML', 'JSON']);
const PHONE_FP = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|^\d{4}-\d{2}-\d{2}|^\d+\.\d+\.\d+/;

function extractFromUserText(text: string): { type: 'contact' | 'url' | 'identifier'; content: string; metadata: Record<string, string> }[] {
  const artifacts: { type: 'contact' | 'url' | 'identifier'; content: string; metadata: Record<string, string> }[] = [];

  // Emails
  const emails = [...new Set(text.match(EMAIL_RE) || [])].filter(e =>
    !EMAIL_SKIP.some(s => e.includes(s))
  );
  for (const email of emails.slice(0, 5)) {
    artifacts.push({ type: 'contact', content: email, metadata: { kind: 'email', source: 'user_input' } });
  }

  // Phone numbers
  const phones = [...new Set(text.match(PHONE_RE) || [])]
    .map(p => p.trim())
    .filter(p => {
      const digits = p.replace(/\D/g, '');
      return digits.length >= 7 && digits.length <= 15 && !PHONE_FP.test(p);
    });
  for (const phone of phones.slice(0, 3)) {
    artifacts.push({ type: 'contact', content: phone, metadata: { kind: 'phone', source: 'user_input' } });
  }

  // URLs
  const urls = [...new Set((text.match(URL_RE) || []).map(u => u.replace(/[.,;:!?)}\]]+$/, '')))];
  for (const url of urls.slice(0, 5)) {
    if (url.length > 500) continue;
    artifacts.push({ type: 'url', content: url, metadata: { source: 'user_input' } });
  }

  // Ticket numbers
  const tickets = [...new Set(text.match(TICKET_RE) || [])].filter(t =>
    !TICKET_SKIP.has(t.split('-')[0]) && t.length < 20
  );
  for (const ticket of tickets.slice(0, 5)) {
    artifacts.push({ type: 'identifier', content: ticket, metadata: { kind: 'ticket', source: 'user_input' } });
  }

  // Money amounts
  const money = [...new Set(text.match(MONEY_RE) || [])];
  for (const amount of money.slice(0, 3)) {
    artifacts.push({ type: 'identifier', content: amount, metadata: { kind: 'money', source: 'user_input' } });
  }

  return artifacts;
}

// ── JSONL parsing helpers ──

interface ToolUseEntry {
  id: string;
  name: string;
  input: Record<string, any>;
}

function getToolResultText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p: any) => p.type === 'text')
      .map((p: any) => p.text || '')
      .join('\n');
  }
  return '';
}

// ── Find all session JSONL files recursively ──

function findAllSessionFiles(): { path: string; sessionId: string; projectDir: string }[] {
  const results: { path: string; sessionId: string; projectDir: string }[] = [];

  try {
    const projectDirs = readdirSync(paths.projectsDir);
    for (const dir of projectDirs) {
      const projectPath = join(paths.projectsDir, dir);
      try {
        const stat = statSync(projectPath);
        if (!stat.isDirectory()) continue;

        const files = readdirSync(projectPath);
        for (const file of files) {
          if (!file.endsWith('.jsonl')) continue;
          if (file.endsWith('.jsonl.bak')) continue;
          const sessionId = file.replace('.jsonl', '');
          // Session IDs are UUIDs
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sessionId)) continue;

          const filePath = join(projectPath, file);
          results.push({ path: filePath, sessionId, projectDir: dir });
        }

        // Also check subdirectories (session dirs that contain subagents etc)
        for (const subEntry of files) {
          const subPath = join(projectPath, subEntry);
          try {
            if (!statSync(subPath).isDirectory()) continue;
            // Check if the dir name looks like a UUID (session dir)
            if (!/^[0-9a-f]{8}-/.test(subEntry)) continue;
            const subFiles = readdirSync(subPath);
            for (const sf of subFiles) {
              if (!sf.endsWith('.jsonl')) continue;
              const subSessionId = sf.replace('.jsonl', '');
              if (!/^[0-9a-f]{8}-/.test(subSessionId)) continue;
              results.push({
                path: join(subPath, sf),
                sessionId: subSessionId,
                projectDir: dir,
              });
            }
          } catch {}
        }
      } catch {}
    }
  } catch (err: any) {
    console.error(`Error scanning projects dir: ${err.message}`);
  }

  return results;
}

function isAlreadyIndexed(sessionId: string): boolean {
  return existsSync(join(SESSIONS_DIR, `${sessionId}.jsonl`));
}

// ── Process a single session JSONL ──

async function processSession(filePath: string, sessionId: string): Promise<number> {
  // Collect all artifacts in memory first, then deduplicate and write once
  const collected: { type: string; content: string; metadata: Record<string, string> }[] = [];
  const pendingToolUses = new Map<string, ToolUseEntry>();

  // Read file as string (faster than readline for our sizes)
  const raw = readFileSync(filePath, 'utf-8');
  const lines = raw.split('\n');

  for (const line of lines) {
    if (!line.trim()) continue;

    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const type = obj.type;

    // ── User messages ──
    if (type === 'user') {
      const message = obj.message;
      if (!message) continue;
      const content = message.content;

      if (typeof content === 'string' && content.length >= 5) {
        const userArtifacts = extractFromUserText(content);
        for (const a of userArtifacts) {
          collected.push({ ...a, metadata: { ...a.metadata, timestamp: String(obj.timestamp || Date.now()) } });
        }
      }

      if (Array.isArray(content)) {
        for (const part of content) {
          if (part.type === 'tool_result' && part.tool_use_id) {
            const toolUse = pendingToolUses.get(part.tool_use_id);
            if (toolUse) {
              const toolOutput = getToolResultText(part.content);
              const artifacts = extractArtifacts({
                session_id: sessionId,
                hook_event_name: 'PostToolUse',
                tool_name: toolUse.name,
                tool_input: toolUse.input,
                tool_output: toolOutput,
                tool_exit_code: part.is_error ? 1 : 0,
                tool_use_id: toolUse.id,
              });
              collected.push(...artifacts);
              pendingToolUses.delete(part.tool_use_id);
            }
          }
        }
      }
    }

    // ── Assistant messages with tool_use ──
    if (type === 'assistant') {
      const message = obj.message;
      if (!message) continue;
      const content = message.content;
      if (!Array.isArray(content)) continue;

      for (const part of content) {
        if (part.type === 'tool_use' && part.id && part.name) {
          pendingToolUses.set(part.id, {
            id: part.id,
            name: part.name,
            input: part.input || {},
          });
        }
      }
    }
  }

  // Deduplicate in memory: same type+content = keep first
  const seen = new Set<string>();
  const unique = collected.filter(a => {
    const key = `${a.type}:${a.content}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Write all at once via store
  if (unique.length > 0) {
    const store = new ArtifactStore(sessionId);
    for (const a of unique) {
      store.store(a.type as any, a.content, a.metadata);
    }
  }

  return unique.length;
}

// ── Main ──

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');

  console.log('');
  console.log('artifacts-mcp — session indexer');
  console.log('');

  console.log('Scanning ~/.claude/projects/ for session files...');
  const sessionFiles = findAllSessionFiles();
  console.log(`Found ${sessionFiles.length} session file(s)`);

  if (sessionFiles.length === 0) {
    console.log('Nothing to index.');
    process.exit(0);
  }

  // Filter already indexed
  let toProcess = sessionFiles;
  if (!force) {
    toProcess = sessionFiles.filter(s => !isAlreadyIndexed(s.sessionId));
    const skipped = sessionFiles.length - toProcess.length;
    if (skipped > 0) {
      console.log(`Skipping ${skipped} already-indexed session(s) (use --force to reindex)`);
    }
  }

  if (toProcess.length === 0) {
    console.log('All sessions already indexed.');
    process.exit(0);
  }

  console.log(`Indexing ${toProcess.length} session(s)...`);
  console.log('');

  let totalArtifacts = 0;
  let processed = 0;
  let errors = 0;

  for (const session of toProcess) {
    processed++;
    const fileSize = statSync(session.path).size;
    const sizeStr = fileSize > 1024 * 1024
      ? `${(fileSize / (1024 * 1024)).toFixed(1)}MB`
      : `${(fileSize / 1024).toFixed(0)}KB`;

    process.stdout.write(
      `  [${processed}/${toProcess.length}] ${session.sessionId.slice(0, 8)}... (${sizeStr}) `
    );

    // Skip huge files (>20MB) — diminishing returns, mostly repeated tool output
    if (fileSize > 20 * 1024 * 1024) {
      console.log(`→ skipped (too large)`);
      continue;
    }

    try {
      const count = await processSession(session.path, session.sessionId);
      totalArtifacts += count;
      console.log(`→ ${count} artifact(s)`);
    } catch (err: any) {
      errors++;
      console.log(`→ ERROR: ${err.message}`);
    }
  }

  console.log('');
  console.log(`Done: ${processed} session(s) processed, ${totalArtifacts} artifact(s) extracted, ${errors} error(s)`);
  console.log(`Artifacts stored in: ${SESSIONS_DIR}`);
  console.log('');
}

main().catch(err => {
  console.error(`Fatal error: ${err.message}`);
  process.exit(1);
});
