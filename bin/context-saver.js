#!/usr/bin/env node

// Entry point for the context-saver hook
// Runs with Node.js native TypeScript support (--experimental-strip-types)

import { run } from '../src/index.ts';

run().catch(err => {
  process.stderr.write(`[context-saver] Fatal error: ${err.message}\n`);
  process.exit(0); // Don't block on errors — fail safe
});
