import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';

export interface ChunkLog {
  lineIndex: number;
  type: string;
  role: string;
  originalSize: number;
  compressedSize: number;
  reductionPercent: string;
  originalPreview: string;
  compressedPreview: string;
}

export interface CompressionLog {
  sessionId: string;
  timestamp: string;
  jsonlPath: string;
  backupPath: string;
  contextBefore: { tokens: number; percent: number };
  contextAfter: { estimatedTokens: number; estimatedPercent: number };
  totalOriginalChars: number;
  totalCompressedChars: number;
  totalReductionPercent: string;
  chunksProcessed: number;
  chunks: ChunkLog[];
  recentUserQuestions: string[];
}

/** Write detailed compression log */
export function writeCompressionLog(log: CompressionLog, config: Config): string {
  mkdirSync(config.logsDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = join(config.logsDir, `${log.sessionId}-${ts}.json`);
  writeFileSync(logPath, JSON.stringify(log, null, 2));
  return logPath;
}

/** Print summary to stderr (visible to user in hook) */
export function printSummary(log: CompressionLog, elapsedMs: number): void {
  const savedTokens = Math.ceil((log.totalOriginalChars - log.totalCompressedChars) / 4);
  const w = process.stderr.write.bind(process.stderr);

  w('\n');
  w('  ✓  COMPRESSION COMPLETE — context preserved\n');
  w('\n');
  w(`  Context: ${log.contextBefore.percent.toFixed(1)}% → ~${log.contextAfter.estimatedPercent.toFixed(1)}% (freed ~${savedTokens.toLocaleString()} tokens)\n`);
  w(`  Chunks:  ${log.chunksProcessed} compressed, ${log.totalReductionPercent} reduction\n`);
  w(`  Time:    ${(elapsedMs / 1000).toFixed(1)}s\n`);

  if (log.chunks.length <= 5) {
    for (const chunk of log.chunks) {
      w(`           ${chunk.role} line ${chunk.lineIndex}: ${(chunk.originalSize / 1024).toFixed(0)}KB → ${(chunk.compressedSize / 1024).toFixed(0)}KB (-${chunk.reductionPercent})\n`);
    }
  } else {
    for (const chunk of log.chunks.slice(0, 3)) {
      w(`           ${chunk.role} line ${chunk.lineIndex}: ${(chunk.originalSize / 1024).toFixed(0)}KB → ${(chunk.compressedSize / 1024).toFixed(0)}KB (-${chunk.reductionPercent})\n`);
    }
    w(`           ... and ${log.chunks.length - 3} more\n`);
  }

  if (log.backupPath) {
    w(`  Backup:  ${log.backupPath.split('/').pop()}\n`);
  }
  w('\n');
  w('  Resuming session with your saved prompt...\n');
  w('\n');
}
