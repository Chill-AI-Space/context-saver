import { readFileSync, writeFileSync, mkdirSync, copyFileSync, renameSync } from 'node:fs';
import { join, basename } from 'node:path';
import type { Config } from './config.ts';
import type { JsonlMessage } from './context-analyzer.ts';

interface CompressedChunk {
  lineIndex: number;
  compressedContent: string;
}

/** Create a backup of the original JSONL */
export function backupJsonl(jsonlPath: string, config: Config): string {
  mkdirSync(config.backupsDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupName = `${basename(jsonlPath, '.jsonl')}-${ts}.jsonl`;
  const backupPath = join(config.backupsDir, backupName);
  copyFileSync(jsonlPath, backupPath);
  return backupPath;
}

/** Apply compressed content to JSONL messages and write back */
export function applyCompression(
  jsonlPath: string,
  messages: JsonlMessage[],
  compressed: CompressedChunk[],
): void {
  // Build a map of lineIndex → compressed content
  const compressionMap = new Map<number, string>();
  for (const c of compressed) {
    compressionMap.set(c.lineIndex, c.compressedContent);
  }

  // Rebuild JSONL
  const outputLines: string[] = [];

  for (const msg of messages) {
    if (compressionMap.has(msg.lineIndex) && msg.parsed) {
      // Replace content in the parsed message
      const modified = structuredClone(msg.parsed);
      if (modified.message?.content) {
        // Replace content with compressed text
        modified.message.content = compressionMap.get(msg.lineIndex)!;

        // If original content was array (content blocks), wrap in text block
        if (Array.isArray(msg.content)) {
          modified.message.content = [
            { type: 'text', text: compressionMap.get(msg.lineIndex)! },
          ];
        }
      }
      outputLines.push(JSON.stringify(modified));
    } else {
      // Keep original line unchanged
      outputLines.push(msg.rawLine);
    }
  }

  // Atomic write: write to tmp file, then rename
  const tmpPath = jsonlPath + '.tmp';
  writeFileSync(tmpPath, outputLines.join('\n') + '\n');
  renameSync(tmpPath, jsonlPath);
}
