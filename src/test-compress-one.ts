import { analyzeSession, getContentString } from './context-analyzer.ts';
import { compressChunks } from './compressor.ts';
import { DEFAULT_CONFIG } from './config.ts';

const HOME = process.env.HOME!;
const jsonlPath = `${HOME}/.claude/projects/-Users-vova-Documents-GitHub--sessions-improvado-2/8f408951-e507-4ddb-bfff-c870884ce99e.jsonl`;

const config = { ...DEFAULT_CONFIG, maxConcurrentCompressions: 1 };
const analysis = analyzeSession(jsonlPath, config);

// Pick a medium-sized chunk for testing (18KB research summary — not a screenshot)
const testChunk = analysis.fatChunks.find(c => c.contentSize > 10000 && c.contentSize < 20000);
if (!testChunk) {
  console.log('No suitable test chunk found');
  process.exit(1);
}

console.log(`Testing compression on line ${testChunk.lineIndex}`);
console.log(`Type: ${testChunk.type}/${testChunk.role}`);
console.log(`Original size: ${(testChunk.contentSize / 1024).toFixed(1)}KB`);
console.log(`Preview: ${getContentString(testChunk.content).slice(0, 200)}...`);
console.log('');
console.log('Calling Gemini...');

const start = Date.now();
const results = await compressChunks([testChunk], analysis.recentUserMessages, config);
const elapsed = Date.now() - start;

const result = results[0];
console.log(`\nDone in ${elapsed}ms`);
console.log(`Compressed: ${(result.originalSize / 1024).toFixed(1)}KB → ${(result.compressedSize / 1024).toFixed(1)}KB`);
console.log(`Reduction: ${((1 - result.compressedSize / result.originalSize) * 100).toFixed(1)}%`);
console.log('\n=== COMPRESSED OUTPUT ===');
console.log(result.compressedContent.slice(0, 2000));
if (result.compressedContent.length > 2000) {
  console.log(`\n... (${result.compressedContent.length - 2000} more chars)`);
}
