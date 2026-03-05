import { findCurrentSession } from './session-finder.ts';
import { analyzeSession } from './context-analyzer.ts';
import { compressChunks } from './compressor.ts';
import { backupJsonl, applyCompression } from './jsonl-editor.ts';
import { writeCompressionLog, printSummary } from './logger.ts';
import type { CompressionLog } from './logger.ts';
import { DEFAULT_CONFIG, type Config } from './config.ts';

/** Read hook input from stdin */
async function readStdin(): Promise<{ prompt: string; cwd: string; session_id?: string }> {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => {
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({ prompt: '', cwd: process.cwd() });
      }
    });
    // Timeout after 1 second if no stdin
    setTimeout(() => {
      if (!data) resolve({ prompt: '', cwd: process.cwd() });
    }, 1000);
  });
}

export async function run(): Promise<void> {
  const config: Config = DEFAULT_CONFIG;
  const log = (msg: string) => process.stderr.write(`[context-saver] ${msg}\n`);

  // 1. Read hook input
  const input = await readStdin();
  const cwd = input.cwd || process.cwd();

  // 2. Find current session JSONL
  const session = findCurrentSession(cwd);
  if (!session) {
    log('No session found, passing through');
    process.exit(0);
  }

  // 3. Analyze context usage
  const analysis = analyzeSession(session.jsonlPath, config);

  log(`Context: ${analysis.currentTokens.toLocaleString()} tokens (${analysis.contextPercent.toFixed(1)}% of ${config.maxContextTokens.toLocaleString()})`);

  // 4. Check threshold
  if (analysis.contextPercent < config.contextThresholdPercent) {
    log(`Below threshold (${config.contextThresholdPercent}%), passing through`);
    process.exit(0);
  }

  log(`ABOVE THRESHOLD! ${analysis.fatChunks.length} fat chunks found`);

  if (analysis.fatChunks.length === 0) {
    log('No fat chunks to compress, passing through');
    process.exit(0);
  }

  // 5. Log what we're about to compress
  log(`Recent user questions for relevance:`);
  for (const q of analysis.recentUserMessages) {
    log(`  [${q.weight}] ${q.content.slice(0, 100)}...`);
  }

  // 6. Backup original
  let backupPath = '';
  if (config.backupEnabled) {
    backupPath = backupJsonl(session.jsonlPath, config);
    log(`Backup: ${backupPath}`);
  }

  // 7. Compress fat chunks via Gemini
  log(`Compressing ${analysis.fatChunks.length} chunks via ${config.geminiModel}...`);
  const results = await compressChunks(
    analysis.fatChunks,
    analysis.recentUserMessages,
    config,
  );

  // 8. Apply compression to JSONL
  const compressedChunks = results.map(r => ({
    lineIndex: r.lineIndex,
    compressedContent: r.compressedContent,
  }));
  applyCompression(session.jsonlPath, analysis.messages, compressedChunks);

  // 9. Calculate results
  const totalOriginal = results.reduce((s, r) => s + r.originalSize, 0);
  const totalCompressed = results.reduce((s, r) => s + r.compressedSize, 0);
  const reductionPercent = ((1 - totalCompressed / totalOriginal) * 100).toFixed(1) + '%';

  // Estimate new context tokens (rough: subtract saved chars / 4)
  const savedChars = totalOriginal - totalCompressed;
  const savedTokens = Math.ceil(savedChars / 4);
  const estimatedNewTokens = Math.max(0, analysis.currentTokens - savedTokens);
  const estimatedNewPercent = (estimatedNewTokens / config.maxContextTokens) * 100;

  // 10. Write log
  const compressionLog: CompressionLog = {
    sessionId: session.sessionId,
    timestamp: new Date().toISOString(),
    jsonlPath: session.jsonlPath,
    backupPath,
    contextBefore: {
      tokens: analysis.currentTokens,
      percent: analysis.contextPercent,
    },
    contextAfter: {
      estimatedTokens: estimatedNewTokens,
      estimatedPercent: estimatedNewPercent,
    },
    totalOriginalChars: totalOriginal,
    totalCompressedChars: totalCompressed,
    totalReductionPercent: reductionPercent,
    chunksProcessed: results.length,
    chunks: results.map(r => ({
      lineIndex: r.lineIndex,
      type: r.type,
      role: r.role,
      originalSize: r.originalSize,
      compressedSize: r.compressedSize,
      reductionPercent: ((1 - r.compressedSize / r.originalSize) * 100).toFixed(1) + '%',
      originalPreview: r.originalPreview,
      compressedPreview: r.compressedPreview,
    })),
    recentUserQuestions: analysis.recentUserMessages.map(m => m.content.slice(0, 500)),
  };

  const logPath = writeCompressionLog(compressionLog, config);
  log(`Log written: ${logPath}`);

  // 11. Print summary and block
  printSummary(compressionLog);

  // Exit 2 = block the message, user must resume
  process.exit(2);
}
