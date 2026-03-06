#!/usr/bin/env node

// Entry point for the context-saver hook
// Runs with Node.js native TypeScript support (--experimental-strip-types)
//
// Usage:
//   As hook:  node --experimental-strip-types bin/context-saver.js
//   Show config: node --experimental-strip-types bin/context-saver.js --config

import { printConfig } from '../src/config.ts';

if (process.argv.includes('--config')) {
  printConfig();
  process.exit(0);
}

const { run } = await import('../src/index.ts');

run().catch(err => {
  process.stderr.write(`[context-saver] Fatal error: ${err.message}\n`);
  process.exit(0); // Don't block on errors — fail safe
});
