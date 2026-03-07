import { readFileSync, appendFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Artifact, ArtifactType, SessionMeta } from './types.ts';

const HOME = process.env.HOME || process.env.USERPROFILE || '/tmp';
const SESSIONS_DIR = join(HOME, '.config', 'artifacts-mcp', 'sessions');
const TTL_HOURS = 24;

export class ArtifactStore {
  private sessionId: string;
  private artifactsPath: string;
  private metaPath: string;
  private cache: Artifact[] | null = null;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
    mkdirSync(SESSIONS_DIR, { recursive: true });
    this.artifactsPath = join(SESSIONS_DIR, `${sessionId}.jsonl`);
    this.metaPath = join(SESSIONS_DIR, `${sessionId}.meta.json`);
    this.ensureMeta();
  }

  private ensureMeta(): void {
    if (!existsSync(this.metaPath)) {
      const meta: SessionMeta = {
        session_id: this.sessionId,
        created_at: Date.now(),
        ended_at: null,
        cwd: process.cwd(),
      };
      writeFileSync(this.metaPath, JSON.stringify(meta) + '\n');
    }
  }

  /** Append a new artifact */
  store(type: ArtifactType, content: string, metadata: Record<string, string> = {}): Artifact {
    const artifact: Artifact = {
      id: randomUUID(),
      session_id: this.sessionId,
      type,
      content,
      metadata,
      created_at: Date.now(),
    };
    appendFileSync(this.artifactsPath, JSON.stringify(artifact) + '\n');
    this.cache = null; // invalidate
    return artifact;
  }

  /** Read all artifacts for this session */
  getAll(): Artifact[] {
    if (this.cache) return this.cache;
    try {
      const raw = readFileSync(this.artifactsPath, 'utf-8');
      this.cache = raw.split('\n')
        .filter(l => l.trim())
        .map(l => {
          try { return JSON.parse(l) as Artifact; }
          catch { return null; }
        })
        .filter(Boolean) as Artifact[];
      return this.cache;
    } catch {
      return [];
    }
  }

  /** Query artifacts by type and/or text search */
  query(opts: { type?: ArtifactType; query?: string; limit?: number }): Artifact[] {
    let results = this.getAll();

    if (opts.type) {
      results = results.filter(a => a.type === opts.type);
    }

    if (opts.query) {
      const q = opts.query.toLowerCase();
      results = results.filter(a =>
        a.content.toLowerCase().includes(q) ||
        Object.values(a.metadata).some(v => v.toLowerCase().includes(q))
      );
    }

    // Most recent first
    results.sort((a, b) => b.created_at - a.created_at);

    if (opts.limit && opts.limit > 0) {
      results = results.slice(0, opts.limit);
    }

    return results;
  }

  /** Get summary grouped by type */
  getSummary(): { total: number; byType: Record<string, number>; recentByType: Record<string, string[]> } {
    const all = this.getAll();
    const byType: Record<string, number> = {};
    const recentByType: Record<string, string[]> = {};

    for (const a of all) {
      byType[a.type] = (byType[a.type] || 0) + 1;
    }

    // Last 5 per type
    for (const type of Object.keys(byType)) {
      const ofType = all
        .filter(a => a.type === type)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, 5);
      recentByType[type] = ofType.map(a => {
        const preview = a.content.length > 200 ? a.content.slice(0, 200) + '...' : a.content;
        return preview;
      });
    }

    return { total: all.length, byType, recentByType };
  }

  /** Mark session as ended (starts 24h TTL) */
  markEnded(): void {
    try {
      const raw = readFileSync(this.metaPath, 'utf-8');
      const meta = JSON.parse(raw) as SessionMeta;
      meta.ended_at = Date.now();
      writeFileSync(this.metaPath, JSON.stringify(meta) + '\n');
    } catch {}
  }

  /** Check if a store has artifacts */
  hasArtifacts(): boolean {
    return this.getAll().length > 0;
  }

  /** Rewrite all artifacts (used after enrichment adds descriptions) */
  rewriteAll(artifacts: Artifact[]): void {
    const content = artifacts.map(a => JSON.stringify(a)).join('\n') + '\n';
    writeFileSync(this.artifactsPath, content);
    this.cache = null;
  }

  /** Deduplicate: don't store if same type+content exists recently */
  storeIfNew(type: ArtifactType, content: string, metadata: Record<string, string> = {}): Artifact | null {
    const existing = this.getAll();
    const isDuplicate = existing.some(a =>
      a.type === type && a.content === content &&
      (Date.now() - a.created_at) < 60_000 // within last minute
    );
    if (isDuplicate) return null;
    return this.store(type, content, metadata);
  }

  /** Get artifacts from the most recently active session (or all active sessions) */
  static getActiveArtifacts(): Artifact[] {
    try {
      const files = readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.jsonl'));
      if (files.length === 0) return [];

      // Sort by modification time, most recent first
      const sorted = files
        .map(f => ({ name: f, mtime: statSync(join(SESSIONS_DIR, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);

      // Read artifacts from all active sessions (most recent first)
      const allArtifacts: Artifact[] = [];
      for (const file of sorted) {
        const sessionId = file.name.replace('.jsonl', '');
        const store = new ArtifactStore(sessionId);
        allArtifacts.push(...store.getAll());
      }

      // Sort all by created_at descending
      allArtifacts.sort((a, b) => b.created_at - a.created_at);
      return allArtifacts;
    } catch {
      return [];
    }
  }

  /** Find the most recently active session ID */
  static findActiveSessionId(): string | null {
    try {
      const files = readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.jsonl'));
      if (files.length === 0) return null;

      const sorted = files
        .map(f => ({ name: f, mtime: statSync(join(SESSIONS_DIR, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);

      return sorted[0].name.replace('.jsonl', '');
    } catch {
      return null;
    }
  }

  /** Clean up expired sessions (24h after ended_at) */
  static cleanup(): number {
    let cleaned = 0;
    try {
      const files = readdirSync(SESSIONS_DIR);
      const metaFiles = files.filter(f => f.endsWith('.meta.json'));

      for (const metaFile of metaFiles) {
        try {
          const raw = readFileSync(join(SESSIONS_DIR, metaFile), 'utf-8');
          const meta = JSON.parse(raw) as SessionMeta;

          if (meta.ended_at && (Date.now() - meta.ended_at) > TTL_HOURS * 60 * 60 * 1000) {
            const sessionId = metaFile.replace('.meta.json', '');
            const artifactsFile = join(SESSIONS_DIR, `${sessionId}.jsonl`);

            try { unlinkSync(join(SESSIONS_DIR, metaFile)); } catch {}
            try { unlinkSync(artifactsFile); } catch {}
            cleaned++;
          }
        } catch {}
      }
    } catch {}
    return cleaned;
  }
}
