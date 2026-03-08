/**
 * Updates CLAUDE.md with current artifact store statistics.
 * Run periodically or after indexing.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const SESSIONS_DIR = join(HOME, '.config', 'artifacts-mcp', 'sessions');
const CLAUDE_MD = join(import.meta.dirname, '..', 'CLAUDE.md');

function roundNum(n: number): string {
  if (n >= 1000) return `~${Math.round(n / 1000)}K`;
  if (n >= 100) return `~${Math.round(n / 100) * 100}`;
  return String(n);
}

function getStats(): { total: number; sessions: number; types: Record<string, number> } {
  const files = readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.jsonl'));
  const types: Record<string, number> = {};
  let total = 0;

  for (const f of files) {
    try {
      const lines = readFileSync(join(SESSIONS_DIR, f), 'utf-8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const a = JSON.parse(line);
          if (a.type) {
            types[a.type] = (types[a.type] || 0) + 1;
            total++;
          }
        } catch {}
      }
    } catch {}
  }

  return { total, sessions: files.length, types };
}

function buildStatsBlock(stats: { total: number; sessions: number; types: Record<string, number> }): string {
  const lines: string[] = [];
  lines.push('## Artifact store stats');
  lines.push('');
  lines.push(`${roundNum(stats.total)} artifacts across ${roundNum(stats.sessions)} sessions. Updated: ${new Date().toISOString().slice(0, 10)}`);
  lines.push('');

  const order = ['url', 'command', 'contact', 'file_path', 'document', 'error', 'identifier', 'config', 'decision', 'code_snippet'];
  const labels: Record<string, string> = {
    url: 'URLs', command: 'commands', contact: 'contacts (emails/phones)',
    file_path: 'file paths', document: 'documents', error: 'errors',
    identifier: 'identifiers (tickets/IPs/keys)', config: 'configs',
    decision: 'decisions', code_snippet: 'code snippets',
  };

  for (const type of order) {
    const count = stats.types[type];
    if (count) {
      lines.push(`- **${roundNum(count)}** ${labels[type] || type}`);
    }
  }

  // Any types not in order
  for (const [type, count] of Object.entries(stats.types)) {
    if (!order.includes(type) && count > 0) {
      lines.push(`- **${roundNum(count)}** ${type}`);
    }
  }

  return lines.join('\n');
}

// ── Main ──

const stats = getStats();
const statsBlock = buildStatsBlock(stats);

let content = readFileSync(CLAUDE_MD, 'utf-8');

// Replace existing stats block or append before Debug section
const statsRegex = /## Artifact store stats\n[\s\S]*?(?=\n## |\n$)/;
if (statsRegex.test(content)) {
  content = content.replace(statsRegex, statsBlock);
} else {
  // Insert before ## Debug
  content = content.replace('## Debug', statsBlock + '\n\n## Debug');
}

writeFileSync(CLAUDE_MD, content);

console.log(`Updated CLAUDE.md: ${stats.total} artifacts, ${stats.sessions} sessions`);
