import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { getContentString } from './context-analyzer.ts';
import type { Config } from './config.ts';
import type { JsonlMessage } from './context-analyzer.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';

export interface CompressResult {
  lineIndex: number;
  originalSize: number;
  compressedSize: number;
  compressedContent: string;
  originalPreview: string;
  compressedPreview: string;
  type: string;
  role: string;
}

/** Get access token from ADC (gcloud) */
function getVertexAccessToken(): string {
  try {
    return execSync('gcloud auth application-default print-access-token 2>/dev/null', { encoding: 'utf-8' }).trim();
  } catch {
    throw new Error('Failed to get access token from gcloud ADC');
  }
}

/** Determine which API to use: Vertex AI (ADC) or Gemini API (key) */
function getApiConfig(): { type: 'vertex'; token: string; project: string } | { type: 'gemini'; apiKey: string } {
  // Prefer Vertex AI with ADC (no rate limit issues)
  try {
    const token = getVertexAccessToken();
    const project = process.env.GOOGLE_CLOUD_PROJECT || 'skillset-analytics-487510';
    return { type: 'vertex', token, project };
  } catch {
    // Fall back to Gemini API key
  }

  if (process.env.GEMINI_API_KEY) {
    return { type: 'gemini', apiKey: process.env.GEMINI_API_KEY };
  }

  const configPath = join(HOME, '.config', 'compact-by-parts', 'gemini-key.txt');
  try {
    const key = readFileSync(configPath, 'utf-8').trim();
    return { type: 'gemini', apiKey: key };
  } catch {
    // empty
  }

  throw new Error(
    'No API access found. Set up gcloud ADC, GEMINI_API_KEY env var, or write key to ~/.config/compact-by-parts/gemini-key.txt'
  );
}

/** Build the compression prompt with weighted relevance context */
function buildPrompt(
  chunk: JsonlMessage,
  recentUserMessages: { content: string; weight: number }[],
  config: Config,
): string {
  const contentStr = getContentString(chunk.content);
  const role = chunk.role || chunk.type;

  const relevanceContext = recentUserMessages
    .map(m => `[weight ${m.weight}] ${m.content}`)
    .join('\n\n');

  const targetSize = Math.round(contentStr.length * config.targetCompressionRatio);

  return `You are compressing a conversation chunk from a Claude Code coding session.
The goal is to reduce size while preserving information relevant to the user's recent questions.

## Recent user questions (weighted by recency — higher weight = more important):
${relevanceContext}

## Chunk to compress
- Type: ${role}
- Original size: ${contentStr.length.toLocaleString()} chars
- Target size: ~${targetSize.toLocaleString()} chars (${Math.round(config.targetCompressionRatio * 100)}% of original)

---
${contentStr.slice(0, config.maxChunkCharsForPrompt)}${contentStr.length > config.maxChunkCharsForPrompt ? '\n\n[...truncated for compression prompt, ' + (contentStr.length - config.maxChunkCharsForPrompt).toLocaleString() + ' more chars...]' : ''}
---

## Instructions:
- Preserve ALL information that could be relevant to the weighted questions above
- Keep: file paths, error messages, code snippets with line numbers, architectural decisions, key data points, variable/function names
- Remove: verbose logs, repeated patterns, boilerplate HTML/DOM, base64 data, full file dumps (keep only relevant sections)
- Remove: long tool outputs where only the conclusion matters
- If content is a screenshot/image description, keep only key visual elements
- Format as concise markdown
- Prefix with: [compressed from ${contentStr.length.toLocaleString()} chars]
- Do NOT add commentary about the compression process itself`;
}

/** Call Gemini via Vertex AI or direct API, with retry */
async function callGemini(
  prompt: string,
  config: Config,
  apiConfig: ReturnType<typeof getApiConfig>,
): Promise<string> {
  const retries = config.geminiRetries;
  const model = config.geminiModel;
  let url: string;
  let headers: Record<string, string>;

  if (apiConfig.type === 'vertex') {
    const region = 'us-central1';
    url = `https://${region}-aiplatform.googleapis.com/v1/projects/${apiConfig.project}/locations/${region}/publishers/google/models/${model}:generateContent`;
    headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiConfig.token}`,
    };
  } else {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiConfig.apiKey}`;
    headers = { 'Content-Type': 'application/json' };
  }

  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: config.geminiTemperature,
      maxOutputTokens: config.geminiMaxOutputTokens,
    },
  });

  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { method: 'POST', headers, body });

    if (res.status === 429 && attempt < retries) {
      const delay = (attempt + 1) * config.geminiRetryDelayMs;
      process.stderr.write(`[compact-by-parts] Rate limited, retrying in ${delay / 1000}s...\n`);
      await new Promise(r => setTimeout(r, delay));
      continue;
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini API error ${res.status}: ${errText.slice(0, 500)}`);
    }

    const data = await res.json() as any;
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error('Empty Gemini response');
    return text;
  }

  throw new Error('Max retries exceeded');
}

/** Compress a batch of fat chunks using Gemini */
export async function compressChunks(
  chunks: JsonlMessage[],
  recentUserMessages: { content: string; weight: number }[],
  config: Config,
): Promise<CompressResult[]> {
  const apiConfig = getApiConfig();
  process.stderr.write(`[compact-by-parts] Using ${apiConfig.type === 'vertex' ? 'Vertex AI' : 'Gemini API'}\n`);

  const results: CompressResult[] = [];

  // Process in batches for concurrency control
  for (let i = 0; i < chunks.length; i += config.maxConcurrentCompressions) {
    const batch = chunks.slice(i, i + config.maxConcurrentCompressions);
    const batchResults = await Promise.all(
      batch.map(async (chunk): Promise<CompressResult> => {
        const contentStr = getContentString(chunk.content);
        const prompt = buildPrompt(chunk, recentUserMessages, config);

        try {
          const compressed = await callGemini(prompt, config, apiConfig);
          return {
            lineIndex: chunk.lineIndex,
            originalSize: contentStr.length,
            compressedSize: compressed.length,
            compressedContent: compressed,
            originalPreview: contentStr.slice(0, 200),
            compressedPreview: compressed.slice(0, 200),
            type: chunk.type,
            role: chunk.role || chunk.type,
          };
        } catch (err: any) {
          // On failure, keep original (fail-safe)
          process.stderr.write(`[compact-by-parts] Compression failed for line ${chunk.lineIndex}: ${err.message}\n`);
          return {
            lineIndex: chunk.lineIndex,
            originalSize: contentStr.length,
            compressedSize: contentStr.length,
            compressedContent: contentStr,
            originalPreview: contentStr.slice(0, 200),
            compressedPreview: contentStr.slice(0, 200),
            type: chunk.type,
            role: chunk.role || chunk.type,
          };
        }
      })
    );
    results.push(...batchResults);
  }

  return results;
}
