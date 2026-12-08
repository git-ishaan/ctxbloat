export type Agent = "claude-code" | "codex" | "gemini" | "cursor";
export const AGENT_LABELS: Record<Agent, string> = { "claude-code": "Claude Code", codex: "Codex", gemini: "Gemini CLI", cursor: "Cursor" };

/** One piece of a transcript that sits in the context window. `chars` is the size of what the model sees. */
export interface Item {
  kind: "user" | "assistant" | "tool_call" | "tool_result" | "attachment" | "summary";
  /** For tool calls and results: the tool ("Read", "Bash", "mcp__github__get_issue", "shell"). */
  tool?: string;
  /** What it was about: a file path for reads, the first words of a command, an MCP server name. Never content. */
  label?: string;
  chars: number;
}

/** A model request with the exact usage the agent logged. `at` is how many items were in the context then. */
export interface Request {
  at: number;
  /** Everything sent: new input + cache reads + cache writes. */
  context: number;
  output: number;
}

/** Fixed overhead the transcript itself records (Claude Code's request shape, Codex's base instructions). */
export interface LoggedOverhead {
  systemChars: number;
  tools: { name: string; chars: number }[];
}

export interface Session {
  agent: Agent;
  id: string;
  file: string;
  /** The project folder the session ran in. */
  project: string | undefined;
  started: Date | undefined;
  items: Item[];
  requests: Request[];
  overhead?: LoggedOverhead;
  /** Item counts at each compaction; items before one no longer sit in the context of later requests. */
  compactions?: number[];
  /** How many of those the agent made on its own because the context was full (Claude Code logs the trigger). */
  autoCompactions?: number;
  /** True when the agent doesn't log usage (Cursor): every number is an estimate. */
  estimatedOnly?: boolean;
  /** MCP servers the agent logged calls to (Codex logs the server; Claude Code's are read from tool names). */
  usedServers?: string[];
}

export interface Part {
  /** "MCP tool definitions", "File reads", … */
  name: string;
  tokens: number;
  /** Children for the flame graph and treemap: per server, per file, per command. */
  children?: Part[];
  /** True when the number is an estimate (shown with ≈). */
  estimated: boolean;
}

export interface Fix {
  id: string;
  title: string;
  /** automatic: `ctxbloat fix --apply` does it; suggestion: you do it. */
  kind: "automatic" | "suggestion";
  /** Estimated tokens saved on every request, or per occurrence for noisy commands. */
  savesPerTurn: number;
  savesPer: "turn" | "occurrence";
  detail: string;
  /** For automatic fixes: what gets written. */
  action?: { agent: Agent; servers: string[] };
}

export interface Report {
  version: string;
  project: string;
  agents: { agent: Agent; sessions: number }[];
  /** Fixed overhead before the first message, from the most recent session that records it. */
  overhead: { total: number; parts: Part[]; estimated: boolean; source: string; agent: Agent; started?: string };
  /** Average share of the context at the end of each session, by source (percent), with its biggest items. */
  during: { name: string; share: number; top: { name: string; tokens: number }[] }[];
  /** The newest session's composition at its last request, for the flame graph and treemap. */
  latest: { agent: Agent; id: string; context: number; parts: Part[] } | null;
  /** Averages over the analyzed sessions. */
  averages: { peakContext: number; requests: number };
  waste: {
    repeatedReads: { file: string; perSession: number; sessions: number }[];
    noisyCommands: { command: string; avgTokens: number; runs: number }[];
    unusedServers: { agent: Agent; server: string; configuredIn: string; tools: number; tokens: number }[];
    rulesFiles: { path: string; tokens: number; sections: { heading: string; tokens: number }[] }[];
    /** SF1: the same instruction loaded twice, and instructions that contradict each other, per agent. */
    rulesLint: RulesLint;
  };
  /** SF3: how often sessions were compacted, and what filled the context just before. */
  compaction: { sessions: number; compacted: number; compactions: number; auto: number | null; before: { name: string; share: number }[] };
  fixes: Fix[];
  notes: string[];
}

export interface RulesLint {
  duplicates: { agent: Agent; text: string; tokens: number; places: string[] }[];
  conflicts: { agent: Agent; a: { place: string; text: string }; b: { place: string; text: string } }[];
}

export class UserError extends Error {
  override name = "UserError";
}
