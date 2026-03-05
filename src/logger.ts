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
export function printSummary(log: CompressionLog): void {
  const w = process.stderr.write.bind(process.stderr);
  w('\n');
  w('╔══════════════════════════════════════════════════════╗\n');
  w('║            context-saver: compression done           ║\n');
  w('╠══════════════════════════════════════════════════════╣\n');
  w(`║ Session: ${log.sessionId.slice(0, 8)}...                            ║\n`);
  w(`║ Context: ${log.contextBefore.percent.toFixed(1)}% → ~${log.contextAfter.estimatedPercent.toFixed(1)}%                           ║\n`);
  w(`║ Chunks compressed: ${log.chunksProcessed}                              ║\n`);
  w(`║ Size reduction: ${log.totalReductionPercent}                             ║\n`);
  w('╠══════════════════════════════════════════════════════╣\n');

  for (const chunk of log.chunks.slice(0, 5)) {
    const sizeStr = `${(chunk.originalSize / 1024).toFixed(0)}KB → ${(chunk.compressedSize / 1024).toFixed(0)}KB`;
    w(`║ Line ${chunk.lineIndex}: ${chunk.role} ${sizeStr.padEnd(20)} -${chunk.reductionPercent} ║\n`);
  }
  if (log.chunks.length > 5) {
    w(`║ ... and ${log.chunks.length - 5} more chunks                           ║\n`);
  }

  w('╠══════════════════════════════════════════════════════╣\n');
  w(`║ Backup: ${log.backupPath.split('/').pop()?.slice(0, 40)}  ║\n`);
  w('╚══════════════════════════════════════════════════════╝\n');
  w('\n');
  w(`Resume your session with:\n`);
  w(`  claude -r ${log.sessionId}\n`);
  w('\n');
}
