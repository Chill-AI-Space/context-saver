/**
 * Analyze a real session JSONL to find what entity types appear.
 * Usage: node --experimental-strip-types src/analyze-session.ts <path-to-jsonl>
 */
import { readFileSync } from 'fs';

const file = process.argv[2] || '';
if (!file) { console.log('Usage: ... <path-to-jsonl>'); process.exit(1); }

const lines = readFileSync(file, 'utf-8').split('\n').filter(l => l.trim());

let allText = '';
let userText = '';

for (const line of lines) {
  try {
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      const content = msg.message?.content;
      if (typeof content === 'string') { allText += content + '\n'; userText += content + '\n'; }
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type === 'text') { allText += b.text + '\n'; userText += b.text + '\n'; }
        }
      }
    }
    if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
      for (const b of msg.message.content) {
        if (b.type === 'text') allText += b.text + '\n';
        if (b.type === 'tool_result') {
          const c = b.content;
          if (typeof c === 'string') allText += c + '\n';
          if (Array.isArray(c)) {
            for (const cb of c) if (cb.type === 'text') allText += cb.text + '\n';
          }
        }
      }
    }
  } catch {}
}

console.log(`Session: ${lines.length} lines, ${(allText.length / 1024 / 1024).toFixed(1)} MB text`);
console.log(`User text: ${(userText.length / 1024).toFixed(0)} KB\n`);

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /\+\d{1,3}[-.\s]?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{2,4}/g;
const IP_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d+)?\b/g;
const TICKET_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const URL_RE = /https?:\/\/[^\s"'<>)\]},]+/g;
const ENV_VAR_RE = /\b[A-Z][A-Z0-9_]{3,}(?=\s*[=:])/g;
const MONEY_RE = /[$€£]\s?\d[\d,]*(?:\.\d{2})?|\d[\d,]*(?:\.\d{2})?\s?(?:USD|EUR|RUB|руб)/g;
const VERSION_RE = /\bv?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?\b/g;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
const API_KEY_RE = /\b(AIza[A-Za-z0-9_-]{35}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{36}|xoxb-[A-Za-z0-9-]+)\b/g;
const ACCOUNT_ID_RE = /(?:account|user|org|project)[_-]?(?:id)?[:\s=]+["']?([a-zA-Z0-9_-]{8,})["']?/gi;

const skip = new Set(['GET', 'POST', 'PUT', 'DELETE', 'HTTP', 'UTF', 'SHA', 'RSA', 'NPM', 'CSS', 'HTML', 'JSON', 'HEAD', 'OPTIONS', 'PATCH', 'AES', 'DNS', 'TCP', 'UDP', 'SSH', 'SSL', 'TLS', 'API']);

function unique(arr: string[]): string[] { return [...new Set(arr)]; }

const entities: Record<string, string[]> = {
  emails: unique(allText.match(EMAIL_RE) || []).filter(e => !e.includes('example.com') && !e.includes('@types') && !e.includes('noreply')),
  phones: unique(allText.match(PHONE_RE) || []).filter(p => p.replace(/\D/g, '').length >= 7),
  ips: unique(allText.match(IP_RE) || []).filter(ip => !ip.startsWith('127.') && !ip.startsWith('0.') && ip !== '0.0.0.0'),
  tickets: unique(allText.match(TICKET_RE) || []).filter(t => !skip.has(t.split('-')[0])),
  urls: unique((allText.match(URL_RE) || []).map(u => u.replace(/[.,;:!?)}\]]+$/, ''))),
  env_vars: unique(allText.match(ENV_VAR_RE) || []).filter(v => v.length > 3),
  money: unique(allText.match(MONEY_RE) || []),
  versions: unique(allText.match(VERSION_RE) || []),
  dates: unique(allText.match(DATE_RE) || []),
  api_keys: unique(allText.match(API_KEY_RE) || []).map(k => k.slice(0, 8) + '...' + k.slice(-4)),
  account_ids: (() => {
    const ids: string[] = [];
    let m: RegExpExecArray | null;
    const re = new RegExp(ACCOUNT_ID_RE.source, ACCOUNT_ID_RE.flags);
    while ((m = re.exec(allText)) !== null) { if (m[1]) ids.push(m[1]); }
    return unique(ids);
  })(),
};

console.log('Entity type    Count   Examples');
console.log('─'.repeat(80));
for (const [type, vals] of Object.entries(entities)) {
  if (vals.length === 0) continue;
  const examples = vals.slice(0, 4).map(v => v.length > 50 ? v.slice(0, 50) + '...' : v).join(' | ');
  console.log(`${type.padEnd(15)} ${String(vals.length).padStart(5)}   ${examples}`);
}
console.log('─'.repeat(80));
console.log(`Total unique entities: ${Object.values(entities).reduce((s, v) => s + v.length, 0)}`);
