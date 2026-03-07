export type ArtifactType =
  // Auto-extracted (regex, deterministic)
  | 'file_path'       // /src/config.ts — with diff context
  | 'command'         // bash commands with description
  | 'error'           // failed commands, stack traces
  | 'url'             // links from output
  | 'identifier'      // ticket numbers, IPs, masked API keys, account IDs

  // Auto-extracted but enrichable by Claude
  | 'contact'         // email, phone, name — Claude can add role (client/colleague/candidate)
  | 'document'        // image, PDF, doc — with description and purpose

  // Claude stores explicitly (contextual, needs understanding)
  | 'decision'        // "chose Postgres over Mongo because..."
  | 'config'          // env vars, settings, credentials context
  | 'code_snippet'    // important code worth preserving

  // Auto-generated safety net
  | 'snapshot';       // session JSONL backup before potential overload

export interface Artifact {
  id: string;
  session_id: string;
  type: ArtifactType;
  content: string;
  metadata: Record<string, string>;
  created_at: number; // epoch ms
}

export interface SessionMeta {
  session_id: string;
  created_at: number;
  ended_at: number | null;
  cwd: string;
}
