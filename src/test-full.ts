import { findCurrentSession, cwdToProjectDir } from './session-finder.ts';
import { analyzeSession, getContentString } from './context-analyzer.ts';
import { backupJsonl } from './jsonl-editor.ts';
import { DEFAULT_CONFIG } from './config.ts';

// Simulate full flow on Improvado session (without Gemini)
const testCwd = '/Users/vova/Documents/GitHub/_sessions/improvado-2';
const projectDir = cwdToProjectDir(testCwd);
console.log('Project dir:', projectDir);

// Test session finder with direct path
const HOME = process.env.HOME!;
const jsonlPath = `${HOME}/.claude/projects/-Users-vova-Documents-GitHub--sessions-improvado-2/8f408951-e507-4ddb-bfff-c870884ce99e.jsonl`;

const config = { ...DEFAULT_CONFIG };
const analysis = analyzeSession(jsonlPath, config);

console.log('\n=== ANALYSIS ===');
console.log(`Context: ${analysis.currentTokens.toLocaleString()} tokens (${analysis.contextPercent.toFixed(1)}%)`);
console.log(`Threshold: ${config.contextThresholdPercent}%`);
console.log(`Would trigger: ${analysis.contextPercent >= config.contextThresholdPercent ? 'YES' : 'NO'}`);
console.log(`Fat chunks: ${analysis.fatChunks.length}`);

console.log('\n=== FAT CHUNKS DETAIL ===');
for (const chunk of analysis.fatChunks) {
  const contentStr = getContentString(chunk.content);
  const preview = contentStr.slice(0, 150).replace(/\n/g, ' ');
  const sizeKB = (chunk.contentSize / 1024).toFixed(0);
  console.log(`\nLine ${chunk.lineIndex} | ${chunk.type}/${chunk.role} | ${sizeKB}KB`);
  console.log(`  Preview: ${preview}...`);
}

console.log('\n=== RELEVANCE CONTEXT ===');
for (const m of analysis.recentUserMessages) {
  console.log(`[${m.weight}] ${m.content.slice(0, 150).replace(/\n/g, ' ')}...`);
}

// Test backup
console.log('\n=== BACKUP TEST ===');
// Don't actually backup the real file - just show what would happen
console.log(`Would backup: ${jsonlPath}`);
console.log(`To: ${config.backupsDir}/8f408951-...-<timestamp>.jsonl`);

// Simulate compression results
const totalOriginal = analysis.fatChunks.reduce((s, c) => s + c.contentSize, 0);
const simCompressed = Math.round(totalOriginal * config.targetCompressionRatio);
const simSavedTokens = Math.ceil((totalOriginal - simCompressed) / 4);

console.log('\n=== SIMULATED RESULTS ===');
console.log(`Original fat chunks: ${(totalOriginal / 1024 / 1024).toFixed(1)}MB`);
console.log(`After 20% compression: ${(simCompressed / 1024 / 1024).toFixed(1)}MB`);
console.log(`Tokens saved: ~${simSavedTokens.toLocaleString()}`);
console.log(`New context: ~${Math.max(0, analysis.currentTokens - simSavedTokens).toLocaleString()} tokens`);
console.log(`New context %: ~${(Math.max(0, analysis.currentTokens - simSavedTokens) / config.maxContextTokens * 100).toFixed(1)}%`);

console.log('\n=== DONE ===');
