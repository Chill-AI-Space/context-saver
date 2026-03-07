export type ArtifactType =
  | 'file_path'
  | 'error'
  | 'command'
  | 'url'
  | 'decision'
  | 'code_snippet'
  | 'config'
  | 'email'
  | 'name'
  | 'image'
  | 'tool_mention'
  | 'identifier';  // API keys (masked), project IDs, ticket numbers, etc.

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
