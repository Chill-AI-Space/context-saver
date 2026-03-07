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
        const compressedText = compressionMap.get(msg.lineIndex)!;
        const originalContent = modified.message.content;

        if (Array.isArray(originalContent)) {
          const hasToolUse = originalContent.some((b: any) => b.type === 'tool_use');

          if (hasToolUse) {
            // tool_use messages: DON'T modify — changing input breaks Claude's validation
            // Skip this chunk (keep original)
            outputLines.push(msg.rawLine);
            continue;
          }

          // tool_result messages: compress content inside block, preserve tool_use_id
          const hasToolResult = originalContent.some((b: any) => b.type === 'tool_result');
          if (hasToolResult) {
            modified.message.content = originalContent.map((block: any) => {
              if (block.type === 'tool_result') {
                return { ...block, content: compressedText };
              }
              return block; // keep other blocks in multi-block messages
            });
          } else {
            // Pure text/other content — replace with single text block
            modified.message.content = [
              { type: 'text', text: compressedText },
            ];
          }
        } else {
          // String content — keep as string (Claude CLI handles string vs array differently)
          modified.message.content = compressedText;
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
