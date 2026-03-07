/**
 * Enrichment service — adds descriptions to raw artifacts via Gemini Flash.
 * Called from PreCompact hook before compaction happens.
 * One batch call, cheap and fast.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactStore } from './mcp-server/store.ts';
import type { Artifact } from './mcp-server/types.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const CONFIG_PATH = join(HOME, '.config', 'artifacts-mcp', 'config.json');

function getApiKey(): string | null {
  // 1. config.json
  try {
    const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
    if (config.geminiApiKey) return config.geminiApiKey;
  } catch {}

  // 2. env var
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;

  return null;
}

/** Build a prompt asking Gemini to describe artifacts */
function buildPrompt(artifacts: Artifact[], recentUserMessages: string[]): string {
  const lines: string[] = [];

  lines.push('You are analyzing artifacts extracted from a coding session.');
  lines.push('For each artifact, add a brief description explaining WHAT it is and WHY it matters.');
  lines.push('');

  if (recentUserMessages.length > 0) {
    lines.push('## Recent user messages (for context):');
    for (const msg of recentUserMessages.slice(0, 5)) {
      lines.push(`> ${msg.slice(0, 300)}`);
    }
    lines.push('');
  }

  lines.push('## Artifacts to describe:');
  lines.push('');

  for (let i = 0; i < artifacts.length; i++) {
    const a = artifacts[i];
    const meta = Object.entries(a.metadata).map(([k, v]) => `${k}=${v}`).join(', ');
    lines.push(`${i + 1}. [${a.type}] ${a.content}${meta ? ` (${meta})` : ''}`);
  }

  lines.push('');
  lines.push('## Instructions:');
  lines.push('For each numbered artifact, respond with ONLY a JSON array of objects:');
  lines.push('[{"index": 1, "description": "brief description"}, ...]');
  lines.push('');
  lines.push('For contacts: include role (client/colleague/candidate/partner/vendor) and company if apparent.');
  lines.push('For files: what the file does and why it was modified.');
  lines.push('For commands: what was the goal.');
  lines.push('For identifiers: what system/project it belongs to.');
  lines.push('For URLs: what the page/service is.');
  lines.push('Keep descriptions under 100 chars each. Respond with ONLY valid JSON array.');

  return lines.join('\n');
}

/** Call Gemini Flash API */
async function callGemini(prompt: string, apiKey: string): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 4096,
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`Gemini API error: ${response.status}`);
  }

  const data = await response.json() as any;
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

/** Parse Gemini response into descriptions */
function parseDescriptions(text: string): Map<number, string> {
  const result = new Map<number, string>();
  try {
    // Extract JSON from response (might have markdown code blocks)
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return result;

    const arr = JSON.parse(jsonMatch[0]) as { index: number; description: string }[];
    for (const item of arr) {
      if (item.index && item.description) {
        result.set(item.index, item.description.slice(0, 200));
      }
    }
  } catch {}
  return result;
}

/** Read recent user messages from JSONL transcript */
function getRecentUserMessages(transcriptPath: string, limit: number = 5): string[] {
  const messages: string[] = [];
  try {
    const lines = readFileSync(transcriptPath, 'utf-8').split('\n').filter(l => l.trim());
    // Read from end
    for (let i = lines.length - 1; i >= 0 && messages.length < limit; i--) {
      try {
        const msg = JSON.parse(lines[i]);
        if (msg.type === 'user') {
          const content = msg.message?.content;
          if (typeof content === 'string') messages.push(content);
          if (Array.isArray(content)) {
            for (const b of content) {
              if (b.type === 'text') messages.push(b.text);
            }
          }
        }
      } catch {}
    }
  } catch {}
  return messages.reverse();
}

export interface EnrichResult {
  enriched: number;
  total: number;
  error?: string;
}

/** Enrich artifacts that lack descriptions */
export async function enrichArtifacts(sessionId: string, transcriptPath?: string): Promise<EnrichResult> {
  const apiKey = getApiKey();
  if (!apiKey) {
    return { enriched: 0, total: 0, error: 'No Gemini API key' };
  }

  const store = new ArtifactStore(sessionId);
  const all = store.getAll();

  // Find artifacts without description
  const needsEnrichment = all.filter(a =>
    !a.metadata.description &&
    ['contact', 'document', 'file_path', 'identifier', 'url', 'config'].includes(a.type)
  );

  if (needsEnrichment.length === 0) {
    return { enriched: 0, total: all.length };
  }

  // Cap at 50 per batch
  const batch = needsEnrichment.slice(0, 50);

  // Get conversation context
  const userMessages = transcriptPath ? getRecentUserMessages(transcriptPath) : [];

  const prompt = buildPrompt(batch, userMessages);

  try {
    const response = await callGemini(prompt, apiKey);
    const descriptions = parseDescriptions(response);

    let enriched = 0;
    for (const [index, description] of descriptions) {
      const artifact = batch[index - 1]; // 1-based
      if (artifact) {
        artifact.metadata.description = description;
        // Update in store — rewrite the JSONL
        enriched++;
      }
    }

    // Rewrite artifacts with descriptions
    if (enriched > 0) {
      store.rewriteAll(all);
    }

    return { enriched, total: all.length };
  } catch (err: any) {
    return { enriched: 0, total: all.length, error: err.message };
  }
}
