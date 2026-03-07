import { readFileSync } from 'node:fs';

export interface Config {
  // Trigger settings
  contextThresholdPercent: number;
  maxContextTokens: number;
  skipLastNMessages: number;

  // Chunk selection
  chunkSelectionPercent: number;
  minChunkSizeChars: number;

  // Compression settings
  relevanceWeights: number[];
  targetCompressionRatio: number;
  maxChunkCharsForPrompt: number;
  maxUserMessageChars: number;
  compressionPrompt: string;

  // Gemini API settings
  geminiApiKey: string;
  geminiModel: string;
  geminiTemperature: number;
  geminiMaxOutputTokens: number;
  geminiRetries: number;
  geminiRetryDelayMs: number;
  maxConcurrentCompressions: number;

  // Storage settings
  autoCompactPercent: number;
  cooldownMinutes: number;
  backupEnabled: boolean;
  logsDir: string;
  backupsDir: string;
}

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';

const DEFAULT_PROMPT = `You are compressing a conversation chunk from a Claude Code coding session.
The goal is to reduce size while preserving information relevant to the user's recent questions.

## Recent user questions (weighted by recency — higher weight = more important):
{{recentQuestions}}

## Chunk to compress
- Type: {{role}}
- Original size: {{originalSize}} chars
- Target size: ~{{targetSize}} chars ({{targetPercent}}% of original)

---
{{content}}
---

## Instructions:
- Preserve ALL information that could be relevant to the weighted questions above
- Keep: file paths, error messages, code snippets with line numbers, architectural decisions, key data points, variable/function names
- Remove: verbose logs, repeated patterns, boilerplate HTML/DOM, base64 data, full file dumps (keep only relevant sections)
- Remove: long tool outputs where only the conclusion matters
- If content is a screenshot/image description, keep only key visual elements
- Format as concise markdown
- Prefix with: [compressed from {{originalSize}} chars]
- Do NOT add commentary about the compression process itself`;

export const DEFAULT_CONFIG: Config = {
  // Trigger: compress when context exceeds this % of max
  contextThresholdPercent: 50,
  // Claude's max context window in tokens
  maxContextTokens: 200000,
  // Don't compress the last N messages (keep recent context intact)
  skipLastNMessages: 5,

  // Take top N% of chunks by cumulative size (sorted largest→smallest)
  // 85 = compress chunks that make up 85% of total compressible content
  // The smallest 15% by cumulative size are skipped
  chunkSelectionPercent: 85,
  // Absolute minimum — skip tiny chunks even if within selection percent
  minChunkSizeChars: 1000,

  // Relevance weights for recent user messages [most recent, ..., oldest]
  relevanceWeights: [1.0, 0.5, 0.25],
  // Target size after compression (0.2 = keep ~20% of original)
  targetCompressionRatio: 0.2,
  // Max chars from a chunk to include in the Gemini prompt
  maxChunkCharsForPrompt: 100000,
  // Max chars to extract from each recent user message for relevance context
  maxUserMessageChars: 2000,
  // Compression prompt template — use {{macros}} for dynamic values
  // Available: {{recentQuestions}}, {{role}}, {{originalSize}}, {{targetSize}},
  //            {{targetPercent}}, {{content}}
  compressionPrompt: DEFAULT_PROMPT,

  // Gemini API key (if set, used instead of gcloud ADC or env var)
  geminiApiKey: '',
  // Gemini model for compression
  geminiModel: 'gemini-2.0-flash',
  // Low temperature for deterministic compression
  geminiTemperature: 0.1,
  // Max output tokens per compression call
  geminiMaxOutputTokens: 8192,
  // Number of retries on rate limit (429)
  geminiRetries: 2,
  // Base delay between retries (multiplied by attempt number)
  geminiRetryDelayMs: 5000,
  // Max parallel Gemini calls (Flash is cheap — go fast)
  maxConcurrentCompressions: 20,

  // Auto-compact threshold override (% of effective window, 50 = ~90K tokens)
  autoCompactPercent: 50,

  // Cooldown after compression (prevents re-triggering while metadata is stale)
  cooldownMinutes: 2,
  // Keep backup of original JSONL before compression
  backupEnabled: true,
  logsDir: `${HOME}/.config/compact-by-parts/logs`,
  backupsDir: `${HOME}/.config/compact-by-parts/backups`,
};

export const CONFIG_PATH = `${HOME}/.config/compact-by-parts/config.json`;

export function loadConfig(): Config {
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf-8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_CONFIG;
  }
}

/** Print all config values with source info (default vs user override) */
export function printConfig(): void {
  const config = loadConfig();
  let userOverrides: Record<string, any> = {};
  try {
    userOverrides = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  } catch {}

  const w = process.stdout.write.bind(process.stdout);
  w('\n compact-by-parts configuration\n');
  w(`  Config file: ${CONFIG_PATH}\n\n`);

  const sections: { title: string; keys: (keyof Config)[] }[] = [
    { title: 'Trigger', keys: ['contextThresholdPercent', 'maxContextTokens', 'skipLastNMessages'] },
    { title: 'Chunk Selection', keys: ['chunkSelectionPercent', 'minChunkSizeChars'] },
    { title: 'Compression', keys: ['relevanceWeights', 'targetCompressionRatio', 'maxChunkCharsForPrompt', 'maxUserMessageChars'] },
    { title: 'Gemini API', keys: ['geminiModel', 'geminiTemperature', 'geminiMaxOutputTokens', 'geminiRetries', 'geminiRetryDelayMs', 'maxConcurrentCompressions'] },
    { title: 'Storage', keys: ['cooldownMinutes', 'backupEnabled', 'logsDir', 'backupsDir'] },
  ];

  for (const section of sections) {
    w(`  [${section.title}]\n`);
    for (const key of section.keys) {
      const value = config[key];
      const isOverridden = key in userOverrides;
      const display = Array.isArray(value) ? JSON.stringify(value) : String(value);
      const marker = isOverridden ? ' (custom)' : '';
      w(`    ${key}: ${display}${marker}\n`);
    }
    w('\n');
  }

  // Show prompt separately (it's long)
  const promptOverridden = 'compressionPrompt' in userOverrides;
  w(`  [Prompt]${promptOverridden ? ' (custom)' : ''}\n`);
  const promptLines = config.compressionPrompt.split('\n');
  w(`    ${promptLines.length} lines, ${config.compressionPrompt.length} chars\n`);
  w(`    Macros: {{recentQuestions}}, {{role}}, {{originalSize}}, {{targetSize}}, {{targetPercent}}, {{content}}\n`);
  w(`    First line: ${promptLines[0].slice(0, 80)}${promptLines[0].length > 80 ? '...' : ''}\n`);
  w('\n');
}
