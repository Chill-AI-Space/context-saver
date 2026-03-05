import { analyzeSession } from './context-analyzer.ts';
import { DEFAULT_CONFIG } from './config.ts';

// Test on the fat Improvado session
const jsonlPath = `${process.env.HOME}/.claude/projects/-Users-vova-Documents-GitHub--sessions-improvado-2/8f408951-e507-4ddb-bfff-c870884ce99e.jsonl`;

console.log('Analyzing session:', jsonlPath);
console.log('');

const analysis = analyzeSession(jsonlPath, DEFAULT_CONFIG);

console.log(`Total messages: ${analysis.messages.length}`);
console.log(`Current tokens: ${analysis.currentTokens.toLocaleString()}`);
console.log(`Context usage: ${analysis.contextPercent.toFixed(1)}%`);
console.log(`Fat chunks (>${DEFAULT_CONFIG.minChunkSizeChars.toLocaleString()} chars): ${analysis.fatChunks.length}`);
console.log('');

console.log('Top 10 fat chunks:');
for (const chunk of analysis.fatChunks.slice(0, 10)) {
  const sizeKB = (chunk.contentSize / 1024).toFixed(0);
  console.log(`  Line ${chunk.lineIndex}: ${chunk.type}/${chunk.role} — ${sizeKB}KB`);
}

console.log('');
console.log('Recent user messages for relevance:');
for (const m of analysis.recentUserMessages) {
  console.log(`  [${m.weight}] ${m.content.slice(0, 100)}...`);
}

console.log('');
const totalFatChars = analysis.fatChunks.reduce((s, c) => s + c.contentSize, 0);
console.log(`Total fat chunk chars: ${totalFatChars.toLocaleString()}`);
console.log(`Estimated tokens in fat chunks: ${Math.ceil(totalFatChars / 4).toLocaleString()}`);
console.log(`If compressed to 20%: ~${Math.ceil(totalFatChars * 0.2 / 4).toLocaleString()} tokens saved`);
