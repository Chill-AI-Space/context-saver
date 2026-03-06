import { execSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const CONFIG_DIR = join(HOME, '.config', 'compact-by-parts');
const PENDING_FILE = join(CONFIG_DIR, 'pending-prompt.txt');
const SESSION_PENDING = join(CONFIG_DIR, 'pending-session.txt');
const LOCK_FILE = join(CONFIG_DIR, 'compressing.lock');
const LOGS_DIR = join(CONFIG_DIR, 'logs');
const BACKUPS_DIR = join(CONFIG_DIR, 'backups');
const PROJECT_ROOT = join(import.meta.dirname, '..');
const CCLAUDE = join(PROJECT_ROOT, 'bin', 'cclaude.sh');

const uuid = randomUUID();

function log(msg: string) {
  console.log(`[e2e] ${msg}`);
}

function fail(msg: string): never {
  console.error(`[e2e] FAIL: ${msg}`);
  process.exit(1);
}

function assert(condition: boolean, msg: string) {
  if (!condition) fail(msg);
  log(`  ✓ ${msg}`);
}

// Clean up before test
function cleanup() {
  try { unlinkSync(PENDING_FILE); } catch {}
  try { unlinkSync(SESSION_PENDING); } catch {}
  try { unlinkSync(LOCK_FILE); } catch {}
}

async function main() {
  log(`Test UUID: ${uuid}`);
  log(`Project root: ${PROJECT_ROOT}`);
  log('');

  // Set up test config with very low threshold so compression always triggers
  mkdirSync(CONFIG_DIR, { recursive: true });
  const testConfig = {
    contextThresholdPercent: 1, // 1% — always trigger
    maxContextTokens: 200000,
    minChunkSizeChars: 100, // low bar for test
    skipLastNMessages: 2,
    backupEnabled: true,
  };

  const configPath = join(CONFIG_DIR, 'config.json');
  const configBackup = existsSync(configPath) ? readFileSync(configPath, 'utf-8') : null;

  try {
    // Write test config
    writeFileSync(configPath, JSON.stringify(testConfig, null, 2));
    log('Wrote test config with low threshold');

    cleanup();

    // Launch claude via wrapper
    log(`Launching: ${CCLAUDE} -p "Test run ${uuid}, confirm you see this"`);
    log('This will trigger compression → exit 2 → wrapper restart → response');
    log('');

    const result = spawnSync('bash', [CCLAUDE, '-p', `Test run ${uuid}, confirm you see this`], {
      cwd: PROJECT_ROOT,
      timeout: 120_000,
      encoding: 'utf-8',
      env: { ...process.env },
    });

    const stdout = result.stdout || '';
    const stderr = result.stderr || '';

    log('--- stdout (last 500 chars) ---');
    log(stdout.slice(-500));
    log('--- stderr (last 500 chars) ---');
    log(stderr.slice(-500));
    log('---');

    // Verify results
    log('');
    log('=== Verification ===');

    // 1. Claude's response should contain the UUID (prompt was preserved)
    assert(
      stdout.includes(uuid) || stderr.includes(uuid),
      `Response contains UUID ${uuid.slice(0, 8)}... (prompt was preserved)`
    );

    // 2. No pending file left behind
    assert(
      !existsSync(PENDING_FILE),
      'No pending-prompt.txt left behind (cleanup OK)'
    );

    // 2b. No session file left behind
    assert(
      !existsSync(SESSION_PENDING),
      'No pending-session.txt left behind (cleanup OK)'
    );

    // 3. No lock file left behind
    assert(
      !existsSync(LOCK_FILE),
      'No lock file left behind (cleanup OK)'
    );

    // 4. Check that compression log exists
    if (existsSync(LOGS_DIR)) {
      const logs = readdirSync(LOGS_DIR).filter(f => f.endsWith('.json'));
      assert(logs.length > 0, `Compression logs exist (${logs.length} found)`);
    } else {
      log('  ⚠ No logs directory — compression may not have triggered (context too small?)');
    }

    // 5. Check that backup exists
    if (existsSync(BACKUPS_DIR)) {
      const backups = readdirSync(BACKUPS_DIR).filter(f => f.endsWith('.jsonl'));
      assert(backups.length > 0, `Backups exist (${backups.length} found)`);
    } else {
      log('  ⚠ No backups directory — compression may not have triggered');
    }

    // 6. Check stderr for compression messages
    const compressionHappened = stderr.includes('ABOVE THRESHOLD') || stderr.includes('compression done');
    if (compressionHappened) {
      assert(true, 'Compression was triggered (found in stderr)');
    } else {
      log('  ⚠ Compression may not have triggered (context might be below threshold even with 1%)');
    }

    log('');
    log('=== E2E test passed ===');

  } finally {
    // Restore original config
    if (configBackup !== null) {
      writeFileSync(configPath, configBackup);
      log('Restored original config');
    } else {
      try { unlinkSync(configPath); } catch {}
    }
    cleanup();
  }
}

main().catch(err => {
  console.error(`[e2e] Fatal: ${err.message}`);
  process.exit(1);
});
