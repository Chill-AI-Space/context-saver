/**
 * artifacts-mcp SessionEnd plugin for claude-hooks.
 * Marks session as ended (24h TTL), cleans up expired sessions.
 */
import { ArtifactStore } from '../mcp-server/store.ts';

export default {
  name: 'artifacts-mcp-session-end',
  version: '0.1.0',
  run(input: { session_id: string; hook_event_name: string }) {
    if (!input.session_id || input.hook_event_name !== 'SessionEnd') return;

    const store = new ArtifactStore(input.session_id);
    store.markEnded();
    process.stderr.write(`[artifacts-mcp] Session ${input.session_id.slice(0, 8)} ended — artifacts expire in 24h\n`);

    const cleaned = ArtifactStore.cleanup();
    if (cleaned > 0) {
      process.stderr.write(`[artifacts-mcp] Cleaned up ${cleaned} expired session(s)\n`);
    }
  },
};
