/**
 * User input extractor — runs as UserPromptSubmit hook.
 * Extracts contacts, identifiers, URLs from user's message text.
 * Fast, no LLM — regex only.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore } from './mcp-server/store.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const LOG_DIR = join(HOME, '.config', 'artifacts-mcp', 'logs');
const DEBUG = process.env.ARTIFACTS_MCP_DEBUG === '1';

function debugLog(msg: string): void {
  if (!DEBUG) return;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(join(LOG_DIR, 'user-input.log'), `[${ts}] ${msg}\n`);
  } catch {}
}

interface HookInput {
  session_id: string;
  hook_event_name: string;
  prompt: string;
  cwd: string;
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?:\+\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{2,4}(?:[-.\s]?\d{2,4})?/g;
const URL_RE = /https?:\/\/[^\s"'<>)\]},]+/g;
const TICKET_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const MONEY_RE = /[$€£]\s?\d[\d,]*(?:\.\d{2})?|\d[\d,]*(?:\.\d{2})?\s?(?:USD|EUR|RUB|руб)/gi;

const EMAIL_SKIP = ['example.com', '@types', 'noreply', '.png', '.jpg'];
const TICKET_SKIP = new Set(['GET', 'POST', 'PUT', 'DELETE', 'HTTP', 'UTF', 'SHA', 'RSA', 'HEAD', 'OPTIONS', 'PATCH', 'CSS', 'HTML', 'JSON']);
const PHONE_FP = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|^\d{4}-\d{2}-\d{2}|^\d+\.\d+\.\d+/;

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

  if (!input.session_id || input.hook_event_name !== 'UserPromptSubmit') {
    process.exit(0);
  }

  const text = input.prompt || '';
  if (text.length < 5) process.exit(0);

  debugLog(`user prompt: ${text.length} chars, session=${input.session_id.slice(0, 8)}`);

  const store = new ArtifactStore(input.session_id);
  let stored = 0;

  // Emails
  const emails = [...new Set(text.match(EMAIL_RE) || [])].filter(e =>
    !EMAIL_SKIP.some(s => e.includes(s))
  );
  for (const email of emails.slice(0, 5)) {
    if (store.storeIfNew('contact', email, { kind: 'email', source: 'user_input' })) stored++;
  }

  // Phone numbers
  const phones = [...new Set(text.match(PHONE_RE) || [])]
    .map(p => p.trim())
    .filter(p => {
      const digits = p.replace(/\D/g, '');
      return digits.length >= 7 && digits.length <= 15 && !PHONE_FP.test(p);
    });
  for (const phone of phones.slice(0, 3)) {
    if (store.storeIfNew('contact', phone, { kind: 'phone', source: 'user_input' })) stored++;
  }

  // URLs
  const urls = [...new Set((text.match(URL_RE) || []).map(u => u.replace(/[.,;:!?)}\]]+$/, '')))];
  for (const url of urls.slice(0, 5)) {
    if (url.length > 500) continue;
    if (store.storeIfNew('url', url, { source: 'user_input' })) stored++;
  }

  // Ticket numbers
  const tickets = [...new Set(text.match(TICKET_RE) || [])].filter(t =>
    !TICKET_SKIP.has(t.split('-')[0]) && t.length < 20
  );
  for (const ticket of tickets.slice(0, 5)) {
    if (store.storeIfNew('identifier', ticket, { kind: 'ticket', source: 'user_input' })) stored++;
  }

  // Money amounts
  const money = [...new Set(text.match(MONEY_RE) || [])];
  for (const amount of money.slice(0, 3)) {
    if (store.storeIfNew('identifier', amount, { kind: 'money', source: 'user_input' })) stored++;
  }

  debugLog(`  stored=${stored} from user prompt`);

  // IMPORTANT: output nothing to stdout — don't modify the prompt
  process.exit(0);
}

main().catch(() => process.exit(0));
