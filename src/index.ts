import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync } from 'node:fs';
import { execSync, spawn } from 'node:child_process';
import { findCurrentSession } from './session-finder.ts';
import { analyzeSession } from './context-analyzer.ts';
import { compressChunks } from './compressor.ts';
import { backupJsonl, applyCompression } from './jsonl-editor.ts';
import { writeCompressionLog, printSummary } from './logger.ts';
import type { CompressionLog } from './logger.ts';
import { loadConfig } from './config.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const CONFIG_DIR = `${HOME}/.config/compact-by-parts`;
const PENDING_FILE = `${CONFIG_DIR}/pending-prompt.txt`;
const SESSION_FILE = `${CONFIG_DIR}/pending-session.txt`;
const TTY_FILE = `${CONFIG_DIR}/pending-tty.txt`;
const FLAGS_FILE = `${CONFIG_DIR}/pending-flags.txt`;
const LOCK_FILE = `${CONFIG_DIR}/compressing.lock`;
const CWD_FILE = `${CONFIG_DIR}/pending-cwd.txt`;
const PROMPT_BACKUP = `${CONFIG_DIR}/prompt-backup.txt`;
const WRAPPER_FILE = `${CONFIG_DIR}/pending-wrapper.txt`;
const COOLDOWN_DIR = `${CONFIG_DIR}/cooldowns`;
// cooldownMinutes comes from config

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

/** Walk up process tree to find the TTY of the ancestor claude process */
function findParentTty(): string | null {
  try {
    let pid = process.ppid;
    for (let i = 0; i < 5 && pid > 1; i++) {
      const tty = execSync(`ps -o tty= -p ${pid} 2>/dev/null`, { encoding: 'utf-8' }).trim();
      if (tty && tty !== '??' && tty !== '') {
        return `/dev/${tty}`;
      }
      // Move up to parent
      const ppid = execSync(`ps -o ppid= -p ${pid} 2>/dev/null`, { encoding: 'utf-8' }).trim();
      pid = parseInt(ppid, 10);
      if (isNaN(pid)) break;
    }
  } catch {}
  return null;
}

/** Extract flags from the parent claude process args (e.g. --dangerously-skip-permissions) */
function findParentFlags(): string[] {
  const flags: string[] = [];
  try {
    let pid = process.ppid;
    for (let i = 0; i < 5 && pid > 1; i++) {
      const args = execSync(`ps -o args= -p ${pid} 2>/dev/null`, { encoding: 'utf-8' }).trim();
      if (args.includes('claude')) {
        // Extract known persistent flags
        for (const flag of ['--dangerously-skip-permissions', '--verbose', '--debug']) {
          if (args.includes(flag)) flags.push(flag);
        }
        break;
      }
      const ppid = execSync(`ps -o ppid= -p ${pid} 2>/dev/null`, { encoding: 'utf-8' }).trim();
      pid = parseInt(ppid, 10);
      if (isNaN(pid)) break;
    }
  } catch {}
  return flags;
}

/** Clean up pending files and lock — used on failure to not lose the prompt */
function failSafe() {
  try { unlinkSync(PENDING_FILE); } catch {}
  try { unlinkSync(SESSION_FILE); } catch {}
  try { unlinkSync(TTY_FILE); } catch {}
  try { unlinkSync(FLAGS_FILE); } catch {}
  try { unlinkSync(CWD_FILE); } catch {}
  try { unlinkSync(PROMPT_BACKUP); } catch {}
  try { unlinkSync(WRAPPER_FILE); } catch {}
  try { unlinkSync(LOCK_FILE); } catch {}
}

/** Kill the parent Claude process so the wrapper/daemon can resume the session */
function killParentClaude(log: (msg: string) => void): void {
  try {
    let pid = process.ppid;
    for (let i = 0; i < 5 && pid > 1; i++) {
      const args = execSync(`ps -o args= -p ${pid} 2>/dev/null`, { encoding: 'utf-8' }).trim();
      if (args.includes('claude') && !args.includes('compact-by-parts')) {
        log(`Sending SIGTERM to Claude (PID ${pid})`);
        process.kill(pid, 'SIGTERM');
        // Escalate to SIGKILL if still alive after 3s
        spawn('sh', ['-c', `sleep 3 && kill -0 ${pid} 2>/dev/null && kill -9 ${pid} 2>/dev/null`], {
          detached: true, stdio: 'ignore',
        }).unref();
        return;
      }
      const ppid = execSync(`ps -o ppid= -p ${pid} 2>/dev/null`, { encoding: 'utf-8' }).trim();
      pid = parseInt(ppid, 10);
      if (isNaN(pid)) break;
    }
    log('Could not find parent Claude process to kill');
  } catch (e: any) {
    log(`Failed to kill parent: ${e.message}`);
  }
}

export async function run(): Promise<void> {
  const config = loadConfig();
  const log = (msg: string) => process.stderr.write(`[compact-by-parts] ${msg}\n`);

  // 0. Kill switch — skip if disabled
  const enabledFile = `${CONFIG_DIR}/enabled`;
  if (!existsSync(enabledFile)) {
    process.exit(0); // Silent — no log spam
  }

  // 1. Read hook input
  const input = await readStdin();
  const cwd = input.cwd || process.cwd();
  const userPrompt = input.prompt || '';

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

  if (analysis.fatChunks.length === 0) {
    log('Above threshold but no fat chunks to compress, passing through');
    process.exit(0);
  }

  // 4b. Cooldown — don't re-compress if we just did (metadata doesn't update after compression)
  const cooldownFile = `${COOLDOWN_DIR}/${session.sessionId}.txt`;
  try {
    const lastTs = parseInt(readFileSync(cooldownFile, 'utf-8'), 10);
    const cooldownMs = config.cooldownMinutes * 60 * 1000;
    const elapsed = Date.now() - lastTs;
    if (elapsed < cooldownMs) {
      log(`Session compressed ${Math.round(elapsed / 1000)}s ago, cooldown (${Math.round((cooldownMs - elapsed) / 1000)}s left). Passing through.`);
      process.exit(0);
    }
  } catch {}

  // 5. Check lock — if already compressing, pass through
  if (existsSync(LOCK_FILE)) {
    log('Compression already in progress (lock exists), passing through');
    process.exit(0);
  }

  // 6. Estimate time & show warning banner
  const totalFatChars = analysis.fatChunks.reduce((s, c) => s + c.contentSize, 0);
  const batches = Math.ceil(analysis.fatChunks.length / config.maxConcurrentCompressions);
  const estimatedSeconds = batches * (totalFatChars > 200000 ? 15 : totalFatChars > 50000 ? 8 : 4);

  const w = process.stderr.write.bind(process.stderr);
  w('\n');
  w('  ⚠  CONTEXT LIMIT APPROACHING — RISK OF CONTEXT LOSS\n');
  w('\n');
  w(`  Context usage: ${analysis.currentTokens.toLocaleString()} / ${config.maxContextTokens.toLocaleString()} tokens (${analysis.contextPercent.toFixed(1)}%)\n`);
  w(`  Threshold:     ${config.contextThresholdPercent}%\n`);
  w('\n');
  w(`  Claude's auto-compact would destroy important context.\n`);
  w(`  Compressing ${analysis.fatChunks.length} chunks (${(totalFatChars / 1024).toFixed(0)} KB) via ${config.geminiModel}...\n`);
  w(`  Estimated time: ~${estimatedSeconds}s. Your prompt is saved and will be replayed.\n`);
  w('\n');

  // 7. Acquire lock
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(LOCK_FILE, String(process.pid));

  // 8. Save prompt backup (crash recovery only — doesn't trigger daemon)
  writeFileSync(PROMPT_BACKUP, userPrompt);

  // Detect TTY and flags early (while Claude process tree is alive)
  const tty = findParentTty();
  if (tty) log(`TTY: ${tty}`);

  const flags = findParentFlags();
  if (flags.length > 0) log(`Flags: ${flags.join(' ')}`);

  // Use session_id from Claude's stdin if available (authoritative)
  const sessionId = input.session_id || session.sessionId;

  log(`Compressing session ${sessionId.slice(0, 8)}... prompt (${userPrompt.length} chars) backed up.`);

  const startTime = Date.now();
  try {
    // 9. Backup original
    let backupPath = '';
    if (config.backupEnabled) {
      backupPath = backupJsonl(session.jsonlPath, config);
      log(`Backup: ${backupPath}`);
    }

    // 10. Compress fat chunks via Gemini
    log(`Compressing ${analysis.fatChunks.length} chunks via ${config.geminiModel}...`);
    const results = await compressChunks(
      analysis.fatChunks,
      analysis.recentUserMessages,
      config,
    );

    // 11. Apply compression to JSONL (atomic write)
    const compressedChunks = results.map(r => ({
      lineIndex: r.lineIndex,
      compressedContent: r.compressedContent,
    }));
    applyCompression(session.jsonlPath, analysis.messages, compressedChunks);

    // 12. Calculate results
    const totalOriginal = results.reduce((s, r) => s + r.originalSize, 0);
    const totalCompressed = results.reduce((s, r) => s + r.compressedSize, 0);
    const reductionPercent = ((1 - totalCompressed / totalOriginal) * 100).toFixed(1) + '%';

    const savedChars = totalOriginal - totalCompressed;
    const savedTokens = Math.ceil(savedChars / 4);
    const estimatedNewTokens = Math.max(0, analysis.currentTokens - savedTokens);
    const estimatedNewPercent = (estimatedNewTokens / config.maxContextTokens) * 100;

    // 13. Write log
    const compressionLog: CompressionLog = {
      sessionId,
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
    printSummary(compressionLog, Date.now() - startTime);

    // 14. Release lock
    try { unlinkSync(LOCK_FILE); } catch {}

    // 15. Write cooldown marker (prevents re-triggering — JSONL metadata doesn't update after compression)
    mkdirSync(COOLDOWN_DIR, { recursive: true });
    writeFileSync(cooldownFile, String(Date.now()));

    // 16. Write pending files for resume (PENDING_FILE last — triggers daemon via WatchPaths)
    writeFileSync(SESSION_FILE, sessionId);
    writeFileSync(CWD_FILE, cwd);
    if (tty) writeFileSync(TTY_FILE, tty);
    if (flags.length > 0) writeFileSync(FLAGS_FILE, flags.join('\n'));
    if (process.env.COMPACT_BY_PARTS_WRAPPER) writeFileSync(WRAPPER_FILE, '1');
    writeFileSync(PENDING_FILE, userPrompt); // Last — triggers daemon

    // 17. Show manual resume command in case auto-resume fails
    const resumeFlags = flags.length > 0 ? ' ' + flags.join(' ') : '';
    log(`Manual resume: cd ${cwd} && claude --resume '${sessionId}'${resumeFlags}`);

    // 18. Kill Claude to free terminal for seamless resume
    log('Stopping Claude for seamless resume...');
    killParentClaude(log);

    // Brief delay for signal delivery, then exit
    await new Promise(r => setTimeout(r, 1000));
    process.exit(0);

  } catch (err: any) {
    // Compression failed — fail-safe: delete pending file, release lock, pass through
    log(`ERROR: ${err.message}`);
    log('Fail-safe: removing pending file, passing through');
    failSafe();
    process.exit(0);
  }
}
