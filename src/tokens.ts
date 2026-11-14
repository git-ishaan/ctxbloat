/**
 * Token estimate for attributing a context window to its parts. Exact totals always come from the usage the agent
 * logged; this only decides how those totals split, so it's labeled ≈ wherever it shows.
 * ponytail: a character heuristic (~3.6 characters per token for prose, fewer for dense code and JSON); a real
 * tokenizer per provider is the upgrade path, and Phase 0 calibrated this against logged usage.
 */
export function estimateTokens(chars: number, dense = false): number {
  return Math.ceil(chars / (dense ? 3.1 : 3.6));
}

/** Characters of a value as the model sees it: strings as-is, everything else as compact JSON. */
export function charsOf(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}
