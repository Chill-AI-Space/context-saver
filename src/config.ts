import { readFileSync } from 'node:fs';

export interface Config {
  contextThresholdPercent: number;
  maxContextTokens: number;
  minChunkSizeChars: number;
  skipLastNMessages: number;
  relevanceWeights: number[];
  targetCompressionRatio: number;
  geminiModel: string;
  maxConcurrentCompressions: number;
  backupEnabled: boolean;
  logsDir: string;
  backupsDir: string;
}

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';

export const DEFAULT_CONFIG: Config = {
  contextThresholdPercent: 50,
  maxContextTokens: 200000,
  minChunkSizeChars: 10000,
  skipLastNMessages: 5,
  relevanceWeights: [1.0, 0.5, 0.25],
  targetCompressionRatio: 0.2,
  geminiModel: 'gemini-2.0-flash',
  maxConcurrentCompressions: 3,
  backupEnabled: true,
  logsDir: `${HOME}/.config/context-saver/logs`,
  backupsDir: `${HOME}/.config/context-saver/backups`,
};

export function loadConfig(): Config {
  const configPath = `${HOME}/.config/context-saver/config.json`;
  try {
    const raw = readFileSync(configPath, 'utf-8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_CONFIG;
  }
}
