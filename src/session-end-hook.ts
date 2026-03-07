/**
 * SessionEnd hook — marks session as ended, starts 24h TTL.
 * Artifacts are NOT deleted immediately — available for debugging.
 */
import { ArtifactStore } from './mcp-server/store.ts';

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  if (!raw.trim()) process.exit(0);

  try {
    const input = JSON.parse(raw);
    if (input.hook_event_name !== 'SessionEnd') process.exit(0);

    if (input.session_id) {
      const store = new ArtifactStore(input.session_id);
      store.markEnded();
      process.stderr.write(`[compact-by-parts] Session ${input.session_id.slice(0, 8)} ended — artifacts expire in 24h\n`);
    }

    // Also clean up any expired sessions
    const cleaned = ArtifactStore.cleanup();
    if (cleaned > 0) {
      process.stderr.write(`[compact-by-parts] Cleaned up ${cleaned} expired session(s)\n`);
    }
  } catch {}

  process.exit(0);
}

main().catch(() => process.exit(0));
