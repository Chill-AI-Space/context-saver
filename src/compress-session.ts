#!/usr/bin/env node
/**
 * Standalone session compressor — runs compression without kill/resume.
 * Usage: node --experimental-strip-types src/compress-session.ts <session-jsonl-path>
 */

import { analyzeSession } from './context-analyzer.ts';
import { compressChunks } from './compressor.ts';
import { backupJsonl, applyCompression } from './jsonl-editor.ts';
import { loadConfig } from './config.ts';

const jsonlPath = process.argv[2];
if (!jsonlPath) {
  console.error('Usage: node --experimental-strip-types src/compress-session.ts <path-to-session.jsonl>');
  process.exit(1);
}

const config = loadConfig();
const log = (msg: string) => process.stderr.write(`[compress] ${msg}\n`);

const analysis = analyzeSession(jsonlPath, config);
log(`Context: ${analysis.currentTokens.toLocaleString()} tokens (${analysis.contextPercent.toFixed(1)}%)`);
log(`Fat chunks: ${analysis.fatChunks.length}`);

if (analysis.fatChunks.length === 0) {
  log('No fat chunks to compress');
  process.exit(0);
}

const backupPath = backupJsonl(jsonlPath, config);
log(`Backup: ${backupPath}`);

log(`Compressing ${analysis.fatChunks.length} chunks via ${config.geminiModel}...`);
const results = await compressChunks(analysis.fatChunks, analysis.recentUserMessages, config);

const compressedChunks = results.map(r => ({
  lineIndex: r.lineIndex,
  compressedContent: r.compressedContent,
}));
applyCompression(jsonlPath, analysis.messages, compressedChunks);

for (const r of results) {
  const pct = ((1 - r.compressedSize / r.originalSize) * 100).toFixed(1);
  log(`  ${r.role} line ${r.lineIndex}: ${(r.originalSize/1024).toFixed(0)}KB → ${(r.compressedSize/1024).toFixed(0)}KB (-${pct}%)`);
}

const totalOrig = results.reduce((s, r) => s + r.originalSize, 0);
const totalComp = results.reduce((s, r) => s + r.compressedSize, 0);
log(`Total: ${(totalOrig/1024).toFixed(0)}KB → ${(totalComp/1024).toFixed(0)}KB (-${((1-totalComp/totalOrig)*100).toFixed(1)}%)`);
log('Done! Session is ready for --resume');
