import { readFileSync } from 'node:fs';
import type { Config } from './config.ts';

export interface JsonlMessage {
  lineIndex: number;
  type: string;
  role?: string;
  content: string | any[];
  contentSize: number;
  uuid?: string;
  parentUuid?: string;
  timestamp?: string;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
  rawLine: string;
  parsed: any;
}

export interface AnalysisResult {
  messages: JsonlMessage[];
  currentTokens: number;
  contextPercent: number;
  fatChunks: JsonlMessage[];
  recentUserMessages: { content: string; weight: number }[];
}

/** Estimate tokens from character count (chars / 4 heuristic) */
function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** Extract text content from message content (string or content blocks array) */
function getContentSize(content: any): number {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let size = 0;
    for (const block of content) {
      if (typeof block === 'string') {
        size += block.length;
      } else if (block.type === 'text') {
        size += (block.text || '').length;
      } else if (block.type === 'thinking') {
        size += (block.thinking || '').length;
      } else if (block.type === 'tool_result') {
        size += getContentSize(block.content || '');
      } else if (block.type === 'tool_use') {
        size += JSON.stringify(block.input || {}).length;
      } else if (block.type === 'image') {
        // Base64 images are huge
        size += (block.source?.data || '').length;
      } else {
        size += JSON.stringify(block).length;
      }
    }
    return size;
  }
  return JSON.stringify(content).length;
}

/** Get string representation of content for compression */
export function getContentString(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(block => {
      if (typeof block === 'string') return block;
      if (block.type === 'text') return block.text || '';
      if (block.type === 'thinking') return `[thinking] ${block.thinking || ''}`;
      if (block.type === 'tool_result') return `[tool_result] ${getContentString(block.content || '')}`;
      if (block.type === 'tool_use') return `[tool: ${block.name}] ${JSON.stringify(block.input || {})}`;
      if (block.type === 'image') return '[image: base64 data]';
      return JSON.stringify(block);
    }).join('\n');
  }
  return JSON.stringify(content);
}

/** Parse JSONL file and analyze context usage */
export function analyzeSession(jsonlPath: string, config: Config): AnalysisResult {
  const raw = readFileSync(jsonlPath, 'utf-8');
  const lines = raw.split('\n').filter(l => l.trim());

  const messages: JsonlMessage[] = [];
  let lastUsage: JsonlMessage['usage'] | undefined;

  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]);
      const msg = parsed.message || {};
      const content = msg.content || '';
      const contentSize = getContentSize(content);

      const entry: JsonlMessage = {
        lineIndex: i,
        type: parsed.type || '?',
        role: msg.role,
        content: msg.content,
        contentSize,
        uuid: parsed.uuid,
        parentUuid: parsed.parentUuid,
        timestamp: parsed.timestamp,
        rawLine: lines[i],
        parsed,
      };

      // Extract usage from assistant messages
      if (parsed.type === 'assistant' && msg.usage) {
        entry.usage = msg.usage;
        lastUsage = msg.usage;
      }

      messages.push(entry);
    } catch {
      // Keep unparseable lines as-is
      messages.push({
        lineIndex: i,
        type: 'raw',
        content: '',
        contentSize: 0,
        rawLine: lines[i],
        parsed: null,
      });
    }
  }

  // Calculate current context tokens from last assistant usage
  let currentTokens = 0;
  if (lastUsage) {
    currentTokens =
      (lastUsage.input_tokens || 0) +
      (lastUsage.cache_creation_input_tokens || 0) +
      (lastUsage.cache_read_input_tokens || 0) +
      (lastUsage.output_tokens || 0);
  } else {
    // Fallback: estimate from total content
    const totalChars = messages.reduce((sum, m) => sum + m.contentSize, 0);
    currentTokens = estimateTokens(totalChars);
  }

  const contextPercent = (currentTokens / config.maxContextTokens) * 100;

  // Find compressible chunks (excluding last N messages, tool_use-only, tiny)
  const skipAfterIndex = messages.length - config.skipLastNMessages;
  const compressible = messages
    .filter(m => {
      if (m.contentSize < config.minChunkSizeChars) return false;
      if (m.lineIndex >= skipAfterIndex) return false;
      if (m.type !== 'user' && m.type !== 'assistant') return false;
      if (Array.isArray(m.content) && m.content.every((b: any) => b.type === 'tool_use')) return false;
      return true;
    })
    .sort((a, b) => b.contentSize - a.contentSize);

  // Select top N% by cumulative size (largest first)
  const totalCompressibleSize = compressible.reduce((s, m) => s + m.contentSize, 0);
  const targetSize = totalCompressibleSize * (config.chunkSelectionPercent / 100);
  let cumulative = 0;
  const fatChunks: JsonlMessage[] = [];
  for (const chunk of compressible) {
    if (cumulative >= targetSize) break;
    fatChunks.push(chunk);
    cumulative += chunk.contentSize;
  }

  // Extract recent user messages with weights
  const userMessages = messages
    .filter(m => m.type === 'user' && m.role === 'user' && m.contentSize > 0)
    .reverse(); // Most recent first

  const recentUserMessages = config.relevanceWeights.map((weight, i) => {
    const msg = userMessages[i];
    if (!msg) return null;
    const text = getContentString(msg.content);
    // Truncate to reasonable size for Gemini prompt
    return {
      content: text.slice(0, config.maxUserMessageChars),
      weight,
    };
  }).filter(Boolean) as { content: string; weight: number }[];

  return {
    messages,
    currentTokens,
    contextPercent,
    fatChunks,
    recentUserMessages,
  };
}
