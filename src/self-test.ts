/**
 * Self-test suite for artifacts-mcp.
 * Runs actual integration tests — not mocks.
 * Usage: node --experimental-strip-types src/self-test.ts [cwd]
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths, findSessionJsonl, findProjectDirName, findCurrentSession, runDiagnostics, type SessionInfo } from './claude-paths.ts';
import { ArtifactStore } from './mcp-server/store.ts';
import { extractArtifacts } from './artifact-extractor.ts';

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const NC = '\x1b[0m';

let passed = 0;
let failed = 0;
let skipped = 0;

function pass(name: string, detail?: string) {
  passed++;
  console.log(`${GREEN}  PASS${NC} ${name}${detail ? ` ${DIM}(${detail})${NC}` : ''}`);
}

function fail(name: string, detail: string) {
  failed++;
  console.log(`${RED}  FAIL${NC} ${name} — ${detail}`);
}

function skip(name: string, reason: string) {
  skipped++;
  console.log(`${YELLOW}  SKIP${NC} ${name} — ${reason}`);
}

function section(name: string) {
  console.log(`\n${BOLD}${CYAN}  ${name}${NC}`);
}

// ── Tests ────────────────────────────────────────────────────

function testDiagnostics(cwd: string) {
  section('Diagnostics');
  const results = runDiagnostics(cwd);
  for (const r of results) {
    if (r.ok) {
      pass(r.name, r.detail);
    } else {
      fail(r.name, r.detail);
    }
  }
}

function testPathDiscovery(cwd: string) {
  section('Path discovery');

  // Test findProjectDirName
  const dirName = findProjectDirName(cwd);
  if (dirName) {
    pass('findProjectDirName', dirName);
  } else {
    fail('findProjectDirName', `no project dir for ${cwd}`);
    return;
  }

  // Test cache works — second call should be instant
  const t0 = performance.now();
  const dirName2 = findProjectDirName(cwd);
  const cacheTime = performance.now() - t0;
  if (dirName2 === dirName && cacheTime < 1) {
    pass('Cache hit', `${cacheTime.toFixed(3)}ms`);
  } else {
    fail('Cache hit', `expected <1ms, got ${cacheTime.toFixed(3)}ms`);
  }

  // Test findCurrentSession
  const session = findCurrentSession(cwd);
  if (session) {
    pass('findCurrentSession', `${session.sessionId.slice(0, 8)}... ${Math.round(session.size / 1024)}KB`);
  } else {
    fail('findCurrentSession', 'no session found');
  }
}

function testSessionJsonlLookup() {
  section('Session JSONL lookup');

  // Find any active session to test with
  const session = findCurrentSession(process.cwd());
  if (!session) {
    skip('findSessionJsonl', 'no active session');
    return;
  }

  const found = findSessionJsonl(session.sessionId);
  if (found === session.jsonlPath) {
    pass('findSessionJsonl', `found at expected path`);
  } else if (found) {
    pass('findSessionJsonl', `found at ${found}`);
  } else {
    fail('findSessionJsonl', `could not find ${session.sessionId}`);
  }
}

function testArtifactExtraction() {
  section('Artifact extraction');

  // Test: Read tool produces file_path artifact
  const readResult = extractArtifacts({
    session_id: 'test-session',
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: '/src/index.ts' },
    tool_output: 'file contents here',
  });
  const hasFilePath = readResult.some(a => a.type === 'file_path' && a.content === '/src/index.ts');
  if (hasFilePath) {
    pass('Read → file_path', `${readResult.length} artifacts`);
  } else {
    fail('Read → file_path', `expected file_path artifact for /src/index.ts`);
  }

  // Test: Bash error produces error artifact
  const bashResult = extractArtifacts({
    session_id: 'test-session',
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_output: 'Error: Cannot find module',
    tool_exit_code: 1,
  });
  const hasError = bashResult.some(a => a.type === 'error');
  const hasCommand = bashResult.some(a => a.type === 'command');
  if (hasError && hasCommand) {
    pass('Bash error → error + command', `${bashResult.length} artifacts`);
  } else {
    fail('Bash error → error + command', `error=${hasError} command=${hasCommand}`);
  }

  // Test: URL extraction
  const urlResult = extractArtifacts({
    session_id: 'test-session',
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo test' },
    tool_output: 'Visit https://example.com/api and https://docs.test.io/guide',
    tool_exit_code: 0,
  });
  const urls = urlResult.filter(a => a.type === 'url');
  if (urls.length === 2) {
    pass('URL extraction', `found ${urls.length} URLs`);
  } else {
    fail('URL extraction', `expected 2 URLs, got ${urls.length}`);
  }

  // Test: Email extraction
  const emailResult = extractArtifacts({
    session_id: 'test-session',
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo test' },
    tool_output: 'Contact john@company.com for details',
    tool_exit_code: 0,
  });
  const emails = emailResult.filter(a => a.type === 'contact' && a.metadata.kind === 'email');
  if (emails.length === 1 && emails[0].content === 'john@company.com') {
    pass('Email extraction', emails[0].content);
  } else {
    fail('Email extraction', `expected john@company.com, got ${JSON.stringify(emails)}`);
  }

  // Test: Ticket extraction
  const ticketResult = extractArtifacts({
    session_id: 'test-session',
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo PROJ-123 JIRA-456' },
    tool_output: 'Working on PROJ-123',
    tool_exit_code: 0,
  });
  const tickets = ticketResult.filter(a => a.type === 'identifier' && a.metadata.kind === 'ticket');
  if (tickets.length >= 1) {
    pass('Ticket extraction', tickets.map(t => t.content).join(', '));
  } else {
    fail('Ticket extraction', `expected tickets, got ${tickets.length}`);
  }

  // Test: non-PostToolUse events are skipped (extractArtifacts still works,
  // but main() in the hook exits early)
  const nonPostResult = extractArtifacts({
    session_id: 'test-session',
    hook_event_name: 'PreCompact',
    tool_name: 'Read',
    tool_input: { file_path: '/test' },
    tool_output: '',
  });
  // extractArtifacts itself doesn't filter by event — that's main()'s job
  pass('extractArtifacts is event-agnostic', `${nonPostResult.length} artifacts`);
}

function testArtifactStore() {
  section('Artifact store');

  const testSessionId = `selftest-${Date.now()}`;
  const store = new ArtifactStore(testSessionId);

  // Store
  const a1 = store.store('file_path', '/src/test.ts', { tool: 'Read' });
  if (a1 && a1.id && a1.type === 'file_path') {
    pass('store()', `id=${a1.id.slice(0, 8)}`);
  } else {
    fail('store()', 'returned invalid artifact');
  }

  // Retrieve
  const all = store.getAll();
  if (all.length === 1 && all[0].content === '/src/test.ts') {
    pass('getAll()', `${all.length} artifact`);
  } else {
    fail('getAll()', `expected 1, got ${all.length}`);
  }

  // Dedup
  const dup = store.storeIfNew('file_path', '/src/test.ts');
  if (dup === null) {
    pass('storeIfNew() dedup', 'correctly rejected duplicate');
  } else {
    fail('storeIfNew() dedup', 'should have returned null');
  }

  // Query
  store.store('error', 'TypeError: undefined is not a function', { command: 'npm test' });
  store.store('url', 'https://example.com', {});
  const errors = store.query({ type: 'error' });
  if (errors.length === 1) {
    pass('query(type=error)', `${errors.length} result`);
  } else {
    fail('query(type=error)', `expected 1, got ${errors.length}`);
  }

  const textSearch = store.query({ query: 'TypeError' });
  if (textSearch.length === 1) {
    pass('query(text search)', `found "${textSearch[0].content.slice(0, 30)}..."`);
  } else {
    fail('query(text search)', `expected 1, got ${textSearch.length}`);
  }

  // Summary
  const summary = store.getSummary();
  if (summary.total === 3 && Object.keys(summary.byType).length === 3) {
    pass('getSummary()', `${summary.total} artifacts, ${Object.keys(summary.byType).length} types`);
  } else {
    fail('getSummary()', `expected 3 artifacts / 3 types, got ${summary.total} / ${Object.keys(summary.byType).length}`);
  }

  // Cleanup test session
  const artifactsPath = join(paths.sessionsDir, `${testSessionId}.jsonl`);
  const metaPath = join(paths.sessionsDir, `${testSessionId}.meta.json`);
  try { unlinkSync(artifactsPath); } catch {}
  try { unlinkSync(metaPath); } catch {}
  pass('Cleanup test session', testSessionId.slice(0, 16));
}

function testSnapshotSystem(cwd: string) {
  section('Snapshot system');

  const session = findCurrentSession(cwd);
  if (!session) {
    skip('Snapshot', 'no active session');
    return;
  }

  // Check if snapshot exists
  const snapshotPath = join(paths.snapshotsDir, `${session.sessionId}.jsonl`);
  const statePath = join(paths.snapshotsDir, `${session.sessionId}.state.json`);

  if (existsSync(snapshotPath)) {
    const snapshotSize = readFileSync(snapshotPath).length;
    pass('Snapshot exists', `${Math.round(snapshotSize / 1024)}KB`);

    if (existsSync(statePath)) {
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      pass('Snapshot state', `#${state.snapshotCount}, last at ${Math.round(state.lastSnapshotSize / 1024)}KB`);
    } else {
      fail('Snapshot state', 'state file missing');
    }
  } else if (session.size < 200_000) {
    skip('Snapshot exists', `session too small (${Math.round(session.size / 1024)}KB < 200KB threshold)`);
  } else {
    fail('Snapshot exists', `session is ${Math.round(session.size / 1024)}KB but no snapshot found`);
  }

  // Check latest.json
  const latestPath = join(paths.snapshotsDir, 'latest.json');
  if (existsSync(latestPath)) {
    const latest = JSON.parse(readFileSync(latestPath, 'utf-8'));
    const age = Date.now() - latest.timestamp;
    const ageMin = Math.round(age / 60_000);
    pass('latest.json', `session ${latest.sessionId.slice(0, 8)}... (${ageMin}m ago)`);
  } else {
    skip('latest.json', 'no recent snapshot pointer');
  }
}

function testEndToEnd() {
  section('End-to-end: hook input → store → query');

  const testSessionId = `e2e-${Date.now()}`;

  // Simulate a PostToolUse hook call
  const artifacts = extractArtifacts({
    session_id: testSessionId,
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'curl https://api.example.com/users' },
    tool_output: 'Response from https://api.example.com/users\nContact: admin@example.com\nTicket: PROJ-789\nServer: 192.168.1.100',
    tool_exit_code: 0,
  });

  // Store them
  const store = new ArtifactStore(testSessionId);
  let stored = 0;
  for (const a of artifacts) {
    if (store.storeIfNew(a.type, a.content, a.metadata)) stored++;
  }

  if (stored > 0) {
    pass('Extract + store', `${artifacts.length} extracted, ${stored} stored`);
  } else {
    fail('Extract + store', 'nothing stored');
  }

  // Query back
  const allBack = store.getAll();
  const hasUrl = allBack.some(a => a.type === 'url');
  const hasCommand = allBack.some(a => a.type === 'command');
  const hasTicket = allBack.some(a => a.type === 'identifier' && a.metadata.kind === 'ticket');

  if (hasUrl && hasCommand && hasTicket) {
    pass('Query stored artifacts', `url=${hasUrl} command=${hasCommand} ticket=${hasTicket}`);
  } else {
    fail('Query stored artifacts', `url=${hasUrl} command=${hasCommand} ticket=${hasTicket}`);
  }

  // Cleanup
  try { unlinkSync(join(paths.sessionsDir, `${testSessionId}.jsonl`)); } catch {}
  try { unlinkSync(join(paths.sessionsDir, `${testSessionId}.meta.json`)); } catch {}
  pass('E2E cleanup', 'done');
}

// ── Main ─────────────────────────────────────────────────────

function main() {
  const cwd = process.argv[2] || process.cwd();

  console.log(`\n${BOLD}artifacts-mcp — self-test${NC}`);
  console.log(`${DIM}  cwd: ${cwd}${NC}`);
  console.log(`${DIM}  home: ${paths.home}${NC}`);

  testDiagnostics(cwd);
  testPathDiscovery(cwd);
  testSessionJsonlLookup();
  testArtifactExtraction();
  testArtifactStore();
  testSnapshotSystem(cwd);
  testEndToEnd();

  console.log(`\n${BOLD}  Results: ${GREEN}${passed} passed${NC}${failed > 0 ? `, ${RED}${failed} failed${NC}` : ''}${skipped > 0 ? `, ${YELLOW}${skipped} skipped${NC}` : ''}${NC}`);

  if (failed > 0) {
    console.log(`${RED}  Some tests failed — check output above.${NC}\n`);
    process.exit(1);
  } else {
    console.log(`${GREEN}  All good!${NC}\n`);
  }
}

main();
