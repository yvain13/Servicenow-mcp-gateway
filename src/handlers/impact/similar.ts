// Pure helpers for similar-incident text matching and at-risk scoring.

export const STOP_WORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was", "one",
  "our", "out", "has", "his", "how", "its", "may", "new", "now", "old", "see", "two", "who", "did",
  "get", "got", "him", "she", "too", "use", "with", "this", "that", "from", "they", "have", "been",
  "were", "will", "your", "what", "when", "where", "which", "while", "there", "their", "then",
  "than", "them", "these", "those", "into", "onto", "over", "under", "about", "after", "before",
  "again", "also", "just", "very", "some", "such", "only", "same", "other", "does", "doing",
  "could", "would", "should", "being", "because", "cannot", "down",
  // ServiceNow noise words
  "issue", "problem", "unable", "error", "please",
]);

export const SIMILAR_TEXT_MIN = 2;

export const MATCH_WEIGHT = { same_ci: 3, same_service: 2, similar_text: 1 } as const;

export function keywords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length >= 3 && !STOP_WORDS.has(w)) out.add(w);
  }
  return out;
}

export function textMatches(a: string, b: string): boolean {
  const kb = keywords(b);
  let shared = 0;
  for (const w of keywords(a)) if (kb.has(w)) shared++;
  return shared >= SIMILAR_TEXT_MIN;
}

export function criticalityWeight(value: string): number {
  switch (value.trim().charAt(0)) {
    case "1": return 4;
    case "2": return 3;
    case "3": return 2;
    case "4": return 1;
    default: return 0;
  }
}

export function riskScore(paths: number, criticality: string): number {
  return paths + criticalityWeight(criticality);
}
