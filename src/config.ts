import { readFileSync } from 'node:fs';

export interface Config {
  // Trigger settings
  contextThresholdPercent: number;
  maxContextTokens: number;
  minChunkSizeChars: number;
  skipLastNMessages: number;

  // Compression settings
  relevanceWeights: number[];
  targetCompressionRatio: number;
  maxChunkCharsForPrompt: number;
  maxUserMessageChars: number;

  // Gemini API settings
  geminiModel: string;
  geminiTemperature: number;
  geminiMaxOutputTokens: number;
  geminiRetries: number;
  geminiRetryDelayMs: number;
  maxConcurrentCompressions: number;

  // Storage settings
  cooldownMinutes: number;
  backupEnabled: boolean;
  logsDir: string;
  backupsDir: string;
}

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';

export const DEFAULT_CONFIG: Config = {
  // Trigger: compress when context exceeds this % of max
  contextThresholdPercent: 50,
  // Claude's max context window in tokens
  maxContextTokens: 200000,
  // Only compress chunks larger than this (chars)
  minChunkSizeChars: 10000,
  // Don't compress the last N messages (keep recent context intact)
  skipLastNMessages: 5,

  // Relevance weights for recent user messages [most recent, ..., oldest]
  relevanceWeights: [1.0, 0.5, 0.25],
  // Target size after compression (0.2 = keep ~20% of original)
  targetCompressionRatio: 0.2,
  // Max chars from a chunk to include in the Gemini prompt
  maxChunkCharsForPrompt: 100000,
  // Max chars to extract from each recent user message for relevance context
  maxUserMessageChars: 2000,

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
  // Max parallel Gemini calls
  maxConcurrentCompressions: 3,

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
    { title: 'Trigger', keys: ['contextThresholdPercent', 'maxContextTokens', 'minChunkSizeChars', 'skipLastNMessages'] },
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
}
